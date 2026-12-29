// The one loop toolchain (adr/agent-db-consolidation.md §2): a loop is
// JavaScript against the host-interface SDK, compiled to wasm with Javy —
// QuickJS compiled to wasm. The compile runs here, daemon-side or in the
// `nine mcp javy` server, never client-side and never in an agent's sandbox:
// the agent hands over source, the toolchain hands back a blob.
//
// The javy binary is operator-provided: NINE_JAVY_BIN or `javy` on PATH. A
// daemon without it still runs loops adopted as blobs (an operator's build);
// authoring from source surfaces the clear refusal below.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// javyBin is the binary the toolchain shells out to.
export function javyBin(): string {
  return process.env.NINE_JAVY_BIN && process.env.NINE_JAVY_BIN !== "" ? process.env.NINE_JAVY_BIN : "javy";
}

// runJavy spawns the toolchain once, resolving with stdout or rejecting with
// the diagnostic the binary printed.
function runJavy(bin: string, args: string[], opts: { cwd?: string } = {}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], cwd: opts.cwd });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => {
      stdout += d;
    });
    p.stderr.on("data", (d) => {
      stderr += d;
    });
    p.on("error", (err) => {
      reject(new Error(`the Javy toolchain is not available (${(err as Error).message}); set NINE_JAVY_BIN or install javy on PATH`));
    });
    p.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      reject(new Error(`javy ${args.join(" ")} failed: ${(stderr || stdout).trim()}`));
    });
  });
}

// javyVersion reports the toolchain version for loop provenance, or "" when
// the binary is absent — the toolchain is optional until a source is compiled.
export async function javyVersion(bin: string): Promise<string> {
  try {
    const { stdout } = await runJavy(bin, ["--version"]);
    const v = stdout.trim();
    return v === "" ? "javy" : `javy ${v.replace(/^javy\s*/i, "")}`;
  } catch {
    return "";
  }
}

// javyCompileSubcommand is the subcommand that builds JS to wasm: javy v9
// renamed `compile` to `build` (older releases only have `compile`). Detected
// once per process and cached.
let compileSubcommand: string | null = null;
async function javyCompileSubcommandOf(bin: string): Promise<string> {
  if (compileSubcommand !== null) return compileSubcommand;
  try {
    const { stdout } = await runJavy(bin, ["--help"]);
    compileSubcommand = /\n\s*build\s/.test(stdout) ? "build" : "compile";
  } catch {
    compileSubcommand = "compile";
  }
  return compileSubcommand;
}

// LoopCompileFn compiles JS source to a wasm blob. The daemon's write path
// and the MCP server both call compileLoopJS; tests swap the module hook.
export type LoopCompileFn = (source: string) => Promise<{ bytes: Uint8Array; toolchain: string }>;

// compileLoopJS compiles one loop: the source is written to a private temp
// dir, `javy compile` builds it, and the wasm bytes come back with the
// toolchain record for the blob's provenance.
export const compileLoopJS: LoopCompileFn = async (source: string): Promise<{ bytes: Uint8Array; toolchain: string }> => {
  const bin = javyBin();
  const dir = await mkdtemp(path.join(os.tmpdir(), "nine-javy-"));
  try {
    const entry = path.join(dir, "entry.js");
    const out = path.join(dir, "entry.wasm");
    await writeFile(entry, source, { mode: 0o600 });
    const sub = await javyCompileSubcommandOf(bin);
    await runJavy(bin, [sub, entry, "-o", out], { cwd: dir });
    const bytes = new Uint8Array(await readFile(out));
    const version = await javyVersion(bin);
    return { bytes, toolchain: version === "" ? "javy" : version };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
};

// loopCompiler is the seam the daemon's handlers and the MCP server both go
// through; tests replace it to compile without the binary.
export let loopCompiler: LoopCompileFn = compileLoopJS;

export function setLoopCompiler(fn: LoopCompileFn): void {
  loopCompiler = fn;
}
