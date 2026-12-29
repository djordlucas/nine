// Port of wasmrunner/internal/wasmhost/host.go (the //go:build cgo file) — the
// Wasm host. The Go version called wasmtime's C API directly so one code path
// ran wasip1 core modules (_start) and wasip2 components
// (wasi:cli/run@0.2.12#run) alike, with WASI stdio attached through file
// paths. This port runs the module in-process with node:wasi + WebAssembly:
//
//   - node:wasi implements the entire wasi_snapshot_preview1 host-function
//     set, which is exactly what the Go linker defined —
//     wasmtime_linker_define_wasi adds no custom host functions — so for
//     wasip1 core modules no host function needed shimming. (The bundled
//     agent-wasip1.wasm imports exactly 20 functions, all
//     wasi_snapshot_preview1: args_get, args_sizes_get, clock_time_get,
//     environ_get, environ_sizes_get, fd_close, fd_fdstat_get,
//     fd_fdstat_set_flags, fd_prestat_get, fd_prestat_dir_name, fd_read,
//     fd_write, path_filestat_get, path_open, poll_oneoff, proc_exit,
//     random_get, sched_yield.)
//   - node:wasi's WASI constructor takes stdio as file descriptors instead of
//     file paths, so callers pass a connected socket fd directly (main.ts)
//     instead of wasmtime's FIFO paths.
//   - wasip2 components cannot run in-process on this Node.js: V8 exposes no
//     WebAssembly.Component (the component-model JS API) and node:wasi has
//     only preview1 bindings. They run out-of-process through the
//     component-model CLI (@bytecodealliance/jco) — see runComponent — with
//     the caller's stdio file descriptors attached to the child, so the
//     module's stdio is still the daemon socket itself.
//
// Error text mirrors the Go mapping: wasmtime errors → "wasm host: <msg>",
// traps → "wasm trap: <msg>", clean proc_exit(0) → nil, non-zero proc_exit →
// "wasm host: Exited with i32 exit status N" (wasmtime's I32Exit message).

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WASI } from "node:wasi";

// The repo's tsconfig lib is ES2022, and TypeScript keeps the WebAssembly
// global declarations only in lib.dom/lib.webworker — pulling either in would
// change the whole program's globals. So the small WebAssembly surface this
// host uses is typed structurally here and bound off globalThis at runtime.
interface WasmModule {
  readonly exports: Record<string, unknown>;
}
interface WasmApi {
  Module: new (bytes: Uint8Array) => WasmModule;
  Instance: new (mod: WasmModule, imports: Record<string, Record<string, unknown>>) => WasmModule;
  Memory: new (descriptor: { initial: number; maximum?: number }) => unknown;
  RuntimeError: new (message?: string) => Error;
}
const Wasm = (globalThis as unknown as { WebAssembly: WasmApi }).WebAssembly;

// wasmPageSize is the linear-memory page size; the Go store limiter
// (wasmtime_store_limiter) caps memory in bytes, which we enforce as a page
// cap (see applyMemoryCap).
const wasmPageSize = 65536;

// errText renders an error the way Go's %s/%w verbs print it: the message only.
function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// WasmTrap marks a wasm trap (WebAssembly.RuntimeError) so runInheritWithLimit
// can reproduce the Go behavior of ignoring trap_out on the inherit path.
class WasmTrap extends Error {}

// MemoryImportSpec describes a memory import entry of the core module, needed
// when the module imports (rather than defines) its linear memory.
interface MemoryImportSpec {
  module: string;
  name: string;
  min: number;
  max: number | null;
}

// --- minimal core-module section walking (for the memory cap) ---------------

// byteAt indexes a byte array under noUncheckedIndexedAccess; reading past the
// end means the module is malformed.
function byteAt(b: Uint8Array, o: number): number {
  const v = b[o];
  if (v === undefined) throw new Error("malformed wasm module: read past end");
  return v;
}

function readUleb(b: Uint8Array, o: number): [value: number, next: number] {
  let result = 0;
  let shift = 0;
  for (;;) {
    const byte = byteAt(b, o++);
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  return [result >>> 0, o];
}

function ulebBytes(n: number): number[] {
  const out: number[] = [];
  let v = n >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

const textDecoder = new TextDecoder();

function readName(b: Uint8Array, o: number): [string, number] {
  const lenAndP = readUleb(b, o);
  const len = lenAndP[0];
  const p = lenAndP[1];
  return [textDecoder.decode(b.subarray(p, p + len)), p + len];
}

interface Section {
  id: number;
  contentStart: number;
  contentEnd: number;
}

// coreSections walks the sections of a core module (\0asm, version 1).
// Returns null for anything else (e.g. a component-model binary, whose layer
// version is 0x0d) or malformed input.
function coreSections(b: Uint8Array): Section[] | null {
  if (
    b.length < 8 || b[0] !== 0x00 || b[1] !== 0x61 || b[2] !== 0x73 || b[3] !== 0x6d ||
    b[4] !== 0x01 || b[5] !== 0x00 || b[6] !== 0x00 || b[7] !== 0x00
  ) {
    return null;
  }
  const sections: Section[] = [];
  let o = 8;
  while (o < b.length) {
    const id = byteAt(b, o++);
    const sizeAndStart = readUleb(b, o);
    const size = sizeAndStart[0];
    const contentStart = sizeAndStart[1];
    const contentEnd = contentStart + size;
    if (contentEnd > b.length) return null;
    sections.push({ id, contentStart, contentEnd });
    o = contentEnd;
  }
  return sections;
}

// skipImportPayload advances past the payload of one import entry of the
// given kind (0 func, 1 memory, 2 table, 3 global, 4 tag).
function skipImportPayload(b: Uint8Array, kind: number, o: number): number {
  if (kind === 0) {
    return readUleb(b, o)[1]; // type index
  }
  if (kind === 1 || kind === 2) {
    // limits (kind 1) or elemtype + limits (kind 2)
    let p = o;
    if (kind === 2) p += 1; // elemtype
    const flags = byteAt(b, p++);
    p = readUleb(b, p)[1]; // min
    if (flags & 0x01) p = readUleb(b, p)[1]; // max
    return p;
  }
  if (kind === 3) return o + 2; // valtype + mutability
  if (kind === 4) return readUleb(b, o)[1]; // attribute + type index
  return o;
}

// applyMemoryCap is the Node stand-in for wasmtime_store_limiter(store,
// memLimitBytes, ...): when memLimitBytes > 0 the module's linear memory may
// never exceed that many bytes. wasmtime fails allocations past the cap;
// here the cap is enforced natively by rewriting the module's memory section
// so its maximum is min(declared max, cap pages) — memory.grow past the cap
// then fails inside the module (the Go/TinyGo runtime turns that into an
// out-of-memory trap), the wasm equivalent of the limiter error. When the
// module imports its memory instead, the caller supplies a WebAssembly.Memory
// with the capped maximum (see memoryImport).
function applyMemoryCap(
  moduleBytes: Uint8Array,
  memLimitBytes: number,
): { bytes: Uint8Array; memoryImport: MemoryImportSpec | null } {
  const sections = coreSections(moduleBytes);
  if (sections === null) return { bytes: moduleBytes, memoryImport: null };
  let memoryImport: MemoryImportSpec | null = null;
  let memorySection: Section | null = null;
  for (const s of sections) {
    const b = moduleBytes;
    if (s.id === 2) {
      const countAndP = readUleb(b, s.contentStart);
      const count = countAndP[0];
      let p = countAndP[1];
      for (let i = 0; i < count; i++) {
        const modAndP = readName(b, p);
        const nameAndP = readName(b, modAndP[1]);
        const mod = modAndP[0];
        const name = nameAndP[0];
        const kind = byteAt(b, nameAndP[1]);
        let q = nameAndP[1] + 1;
        if (kind === 1) {
          const flags = byteAt(b, q++);
          const minAndQ = readUleb(b, q);
          const min = minAndQ[0];
          q = minAndQ[1];
          let max: number | null = null;
          if (flags & 0x01) {
            const maxAndQ = readUleb(b, q);
            max = maxAndQ[0];
            q = maxAndQ[1];
          }
          memoryImport = { module: mod, name, min, max };
        }
        p = skipImportPayload(b, kind, q);
      }
    } else if (s.id === 5) {
      memorySection = s;
    }
  }
  if (memLimitBytes <= 0 || memorySection === null) {
    return { bytes: moduleBytes, memoryImport };
  }
  // Patch the memory section: every entry gets flags|0x01 and
  // max = min(existing max ?? 65536 (the memory32 ceiling), capPages).
  const capPages = Math.floor(memLimitBytes / wasmPageSize);
  const b = moduleBytes;
  const s = memorySection;
  const countAndP = readUleb(b, s.contentStart);
  const count = countAndP[0];
  let p = countAndP[1];
  const entries: number[] = [...ulebBytes(count)];
  for (let i = 0; i < count; i++) {
    const flags = byteAt(b, p++);
    const minAndQ = readUleb(b, p);
    const min = minAndQ[0];
    let q = minAndQ[1];
    let max: number | null = null;
    if (flags & 0x01) {
      const maxAndQ = readUleb(b, q);
      max = maxAndQ[0];
      q = maxAndQ[1];
    }
    const newMax = Math.min(max ?? 65536, capPages);
    entries.push(flags | 0x01, ...ulebBytes(min), ...ulebBytes(newMax));
    p = q;
  }
  // Rebuild the binary with the patched section (section sizes are re-encoded).
  const out: number[] = [...b.subarray(0, 8)];
  for (const sec of sections) {
    out.push(sec.id);
    const content =
      sec === memorySection ? new Uint8Array(entries) : b.subarray(sec.contentStart, sec.contentEnd);
    out.push(...ulebBytes(content.length));
    for (const byte of content) out.push(byte);
  }
  return { bytes: new Uint8Array(out), memoryImport };
}

// --- running -----------------------------------------------------------------

interface CoreRunOptions {
  stdinFd: number;
  stdoutFd: number;
  stderrFd: number;
  args: string[];
  env: Record<string, string | undefined>;
  memLimitBytes: number;
}

// runCore instantiates a wasip1 core module under node:wasi and runs _start to
// completion, returning the WASI exit code. Compile/instantiate/host errors
// throw Error("wasm host: ..."); wasm traps throw WasmTrap("wasm trap: ...").
function runCore(moduleBytes: Uint8Array, opts: CoreRunOptions): number {
  const { bytes, memoryImport } = applyMemoryCap(moduleBytes, opts.memLimitBytes);
  let mod: WasmModule;
  try {
    mod = new Wasm.Module(bytes);
  } catch (err) {
    // wasmtime_module_new error
    throw new Error(`wasm host: ${errText(err)}`);
  }
  const wasi = new WASI({
    version: "preview1",
    args: opts.args,
    env: opts.env,
    // No preopens: the Go host set none (wasi_config_* only set stdio/argv/
    // env), so the module gets no filesystem — and WASI has no network —
    // which is the wasm sandbox of adr/wasm-agents.md.
    stdin: opts.stdinFd,
    stdout: opts.stdoutFd,
    stderr: opts.stderrFd,
    // proc_exit returns the exit code instead of terminating the runner
    // (wasmtime_error_exit_status in Go).
    returnOnExit: true,
  });
  const imports = wasi.getImportObject() as Record<string, Record<string, unknown>>;
  if (memoryImport !== null) {
    // The module imports its linear memory: supply one whose maximum carries
    // the cap (wasmtime's store limiter equivalent for imported memories).
    let maximum: number | undefined;
    if (opts.memLimitBytes > 0) {
      maximum = Math.min(memoryImport.max ?? 65536, Math.floor(opts.memLimitBytes / wasmPageSize));
    } else {
      maximum = memoryImport.max ?? undefined;
    }
    try {
      const memory = new Wasm.Memory(
        maximum === undefined ? { initial: memoryImport.min } : { initial: memoryImport.min, maximum },
      );
      (imports[memoryImport.module] ??= {})[memoryImport.name] = memory;
    } catch (err) {
      throw new Error(`wasm host: ${errText(err)}`);
    }
  }
  let inst: WasmModule;
  try {
    inst = new Wasm.Instance(mod, imports);
  } catch (err) {
    // wasmtime_linker_instantiate error
    throw new Error(`wasm host: ${errText(err)}`);
  }
  // wasmtime_instance_export_get(..., "_start") must exist and be a func.
  if (typeof inst.exports._start !== "function") {
    throw new Error("wasm host: module has no _start export");
  }
  try {
    return wasi.start(inst as unknown as object) as number;
  } catch (err) {
    if (err instanceof Wasm.RuntimeError) {
      throw new WasmTrap(`wasm trap: ${err.message}`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  }
}

// jcoRunner resolves the component-model runner CLI shipped by
// @bytecodealliance/jco (a runtime dependency): its dist/jco.js is spawned as
// `node jco.js run <module.wasm> [args…]` with the caller's stdio fds, so the
// component's WASI stdio is the same socket/fd the in-process wasip1 path
// gets. Throws the loud error when the package is not installed.
function jcoRunner(): string {
  try {
    const req = createRequire(import.meta.url);
    // The package's exports map does not expose the CLI (bin: dist/jco.js),
    // so resolve the package entry and take the sibling CLI file.
    const entry = req.resolve("@bytecodealliance/jco");
    return path.join(path.dirname(entry), "jco.js");
  } catch {
    throw new Error(
      "wasm host: wasip2 components need the component-model runtime @bytecodealliance/jco (npm install @bytecodealliance/jco); this Node.js (" +
        `V8 ${process.versions.v8}) has no WebAssembly.Component in-process; use the wasip1 module (agent-wasip1.wasm) for in-process runs`,
    );
  }
}

// runComponent is the wasip2 path (Go: wasmtime_component_linker_add_wasip2 +
// wasi:cli/run@0.2.12#run). The bundled agent-wasip2.wasm is a component-model
// binary importing the wasi:*@0.2.x interfaces; Node cannot instantiate it
// in-process, so it runs as a `jco run` child with the caller's stdio fds
// attached — the module's stdin/stdout is the daemon socket exactly as in
// the wasip1 path. The linear-memory cap has no jco equivalent (jco exposes
// none), so it applies to wasip1 only. Returns the WASI exit code like
// runCore; traps and non-zero exits surface through the child's stderr and
// exit status.
async function runComponent(moduleBytes: Uint8Array, opts: CoreRunOptions): Promise<number> {
  const jco = jcoRunner();
  const dir = await mkdtemp(path.join(os.tmpdir(), "nine-wasip2-"));
  try {
    const wasmPath = path.join(dir, "module.wasm");
    await writeFile(wasmPath, moduleBytes, { mode: 0o600 });
    // argv[0] is the program name for wasip1; jco supplies its own argv[0]
    // (the module path), so pass the caller's args after it.
    const args = opts.args.slice(1);
    const code: number = await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [jco, "run", wasmPath, ...args], {
        stdio: [opts.stdinFd, opts.stdoutFd, opts.stderrFd],
        env: opts.env,
      });
      p.on("error", (err) => reject(new Error(`wasm host: ${errText(err)}`)));
      p.on("close", (c) => resolve(c ?? 0));
    });
    return code;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// run is the port of wasmhost.Run: instantiate the module and run it to
// completion with WASI stdio on the given file descriptors (the Go version
// took FIFO paths; node:wasi takes fds, and main.ts passes the daemon
// socket's fd). args become the module's WASI argv (without args, argv is
// just ["agent"]).
export function run(
  format: string,
  moduleBytes: Uint8Array,
  stdinFd: number,
  stdoutFd: number,
  ...args: string[]
): Promise<void> {
  return runWithLimit(format, moduleBytes, stdinFd, stdoutFd, 0, ...args);
}

// runWithLimit is run with a linear-memory cap in bytes (0 = default), the
// wasm form of [agents] max_memory_mb (adr/wasm-agents.md §2).
export async function runWithLimit(
  format: string,
  moduleBytes: Uint8Array,
  stdinFd: number,
  stdoutFd: number,
  memLimitBytes: number,
  ...args: string[]
): Promise<void> {
  if (format === "wasip2") {
    const code = await runComponent(moduleBytes, {
      stdinFd,
      stdoutFd,
      stderrFd: 2, // wasi_config_inherit_stderr
      args: args.length > 0 ? args : ["agent"],
      env: process.env, // wasi_config_inherit_env
      memLimitBytes: 0, // no jco equivalent; wasip1-only
    });
    if (code === 0) return;
    throw new Error(`wasm host: Exited with i32 exit status ${code}`);
  }
  // cArgv: args[0] is the program name; without args argv is ["agent"].
  const argv = args.length > 0 ? args : ["agent"];
  const code = runCore(moduleBytes, {
    stdinFd,
    stdoutFd,
    stderrFd: 2, // wasi_config_inherit_stderr
    args: argv,
    env: process.env, // wasi_config_inherit_env: tool input (NINE_TOOL_INPUT) and agent identity reach the module
    memLimitBytes,
  });
  if (code === 0) return; // clean WASI proc_exit(0)
  // Non-zero proc_exit: wasmtime reports it as an error whose message is the
  // I32Exit display "Exited with i32 exit status N".
  throw new Error(`wasm host: Exited with i32 exit status ${code}`);
}

// runInherit is the port of wasmhost.RunInherit: run the module with the host
// process's own stdio (oneshot mode), returning [exitCode, err].
export function runInherit(
  format: string,
  moduleBytes: Uint8Array,
): Promise<[exitCode: number, err: Error | null]> {
  return runInheritWithLimit(format, moduleBytes, 0);
}

// runInheritWithLimit is runInherit with a linear-memory cap in bytes.
export async function runInheritWithLimit(
  format: string,
  moduleBytes: Uint8Array,
  memLimitBytes: number,
): Promise<[exitCode: number, err: Error | null]> {
  if (format === "wasip2") {
    // Go returns (1, "wasm host: ...") for a wasmtime error without an exit
    // status on this path.
    try {
      const code = await runComponent(moduleBytes, {
        stdinFd: 0,
        stdoutFd: 1,
        stderrFd: 2,
        args: ["main"], // make_wasi_inherit's argv
        env: {}, // make_wasi_inherit does not inherit the environment
        memLimitBytes: 0,
      });
      return [code, null];
    } catch (err) {
      return [1, err instanceof Error ? err : new Error(String(err))];
    }
  }
  try {
    const code = runCore(moduleBytes, {
      stdinFd: 0,
      stdoutFd: 1,
      stderrFd: 2, // wasi_config_inherit_stdin/stdout/stderr
      args: ["main"], // make_wasi_inherit's argv
      // make_wasi_inherit does NOT call wasi_config_inherit_env (unlike the
      // bridge path), so a oneshot module sees an empty environment.
      env: {},
      memLimitBytes,
    });
    return [code, null];
  } catch (err) {
    if (err instanceof WasmTrap) {
      // Go's RunInheritWithLimit passes trap_out to the C calls but never
      // consults it: a trapped module returns (0, nil) there. Ported as-is.
      return [0, null];
    }
    return [1, err instanceof Error ? err : new Error(String(err))];
  }
}
