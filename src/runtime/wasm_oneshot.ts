import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import path from "node:path";
import { log } from "../util/logger.js";
import { checkRunnerPerms } from "../wasmassets/materialize.js";
import { materializeRunner } from "../wasmassets/materialize.js";
import { fileExists } from "./wasm_subagent.js";

// runWasmOneshot executes a Wasm module once in the wasm-runner (never in the
// daemon process) with no filesystem or network capabilities, and returns the
// module's stdout (adr/wasm-agents.md §4, go_run). The runner is spawned per
// call in --oneshot mode with WASI stdio inherited, so the runner's captured
// stdout is the module's stdout.
export async function runWasmOneshot(signal: AbortSignal | undefined, wasm: Uint8Array, format: string): Promise<string> {
  const [runnerBin, cleanup] = await resolveRunnerBin();
  try {
    const hs = JSON.stringify({
      module_b64: Buffer.from(wasm).toString("base64"),
      format,
    });
    // exec.CommandContext(ctx, runnerBin, "--oneshot") with Stdin = lineReader
    const child = spawn(runnerBin, ["--oneshot"], { stdio: ["pipe", "pipe", "pipe"] });
    const stdin = newLineReader(Buffer.from(hs + "\n"));
    stdin.pipe(child.stdin!);

    let out = Buffer.alloc(0);
    let errText = "";
    child.stdout!.on("data", (d: Buffer) => {
      out = Buffer.concat([out, d]);
    });
    child.stderr!.on("data", (d: Buffer) => {
      errText += d.toString("utf8");
    });
    const onAbort = () => {
      child.kill();
    };
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }
    const code: number | null = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (c) => resolve(c));
    });
    signal?.removeEventListener("abort", onAbort);
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("context canceled");
    }
    if (code !== 0) {
      // Go's cmd.Output() error: *exec.ExitError → "exit status N"
      throw new Error(`wasm-runner: exit status ${code === null ? "?" : code}${errText ? ": " + errText.trim() : ""}`);
    }
    return out.toString("utf8");
  } finally {
    await cleanup();
  }
}

// resolveRunnerBin finds nine-wasm-runner: NINE_WASM_RUNNER_BIN, then next to
// the nine binary, then the embedded copy (wasmassets tag, materialized into a
// private 0700 dir as a read-only 0500 binary). The returned cleanup removes a
// materialized copy. On-disk runners that are group/world-writable are logged
// as a warning — swapping them would hand the swapper the daemon's worker socket.
export async function resolveRunnerBin(): Promise<[bin: string, cleanup: () => Promise<void>]> {
  const noop = async () => {};
  const check = async (p: string): Promise<[string, () => Promise<void>]> => {
    const w = await checkRunnerPerms(p);
    if (w !== "") {
      log.warn(w); // G706: the path in w went through logsafe.Value
    }
    return [p, noop];
  };
  const env = process.env.NINE_WASM_RUNNER_BIN;
  if (env !== undefined && env !== "") {
    return check(env);
  }
  try {
    const exe = process.execPath;
    const candidate = path.join(path.dirname(exe), "nine-wasm-runner");
    if (await fileExists(candidate)) {
      return check(candidate);
    }
  } catch {
    // os.Executable error → fall through to the embedded copy
  }
  const [p, cleanupFn, err] = await materializeRunner();
  if (p !== "") {
    return [p, cleanupFn ?? noop];
  }
  if (err !== null) throw err;
  throw new Error("wasm-runner binary not found (set NINE_WASM_RUNNER_BIN or build with -tags wasmassets)");
}

// lineReader is the io.Reader feeding the runner's stdin one buffer at a time
// (kept as a named type for parity with the Go original; Readable.from plays the role).
export class lineReader extends Readable {
  private b: Buffer;
  constructor(b: Uint8Array) {
    super();
    this.b = Buffer.from(b);
  }
  override _read(): void {
    if (this.b.length === 0) {
      this.push(null);
      return;
    }
    this.push(this.b);
    this.b = Buffer.alloc(0);
  }
}

export function newLineReader(b: Uint8Array): lineReader {
  return new lineReader(b);
}
