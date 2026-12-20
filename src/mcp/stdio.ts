import { spawn, type ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { Mutex } from "../util/mutex.js";
import { goMarshal, hasParams, ctxErrText } from "./mcp.js";
import { applyConnOpts, type Conn, type ConnOption } from "./client.js";
import { killGroup } from "./proc_unix.js";

// This is the JSON-RPC 2.0 stdio client for talking to an MCP server. stdio has
// no per-message framing, so a response can only be matched to its request by
// owning the stream for the whole round trip; the transport is serial and the
// caller declares that honestly (max_concurrent: 1) rather than discovering it
// as contention (R-PLUG.8).
//
// Reads are serialized under a mutex for that reason.

// scannerMaxBytes bounds a single JSON-RPC line. MCP responses carry tool
// output inline, which can be large — the go-toolset's compile_go returns a
// base64 Wasm module, and modules are capped at 10 MB (memory.ToolModuleMaxBytes),
// i.e. ~13.4 MB base64 plus the JSON envelope, so 4 MB was not enough.
export const scannerMaxBytes = 16 * 1024 * 1024;

// stdioStopGraceMs is how long an MCP server gets to exit on its own after
// stdin closes, before it is killed.
const stdioStopGraceMs = 3 * 1000;

/**
 * LineScanner is bufio.Scanner over a stream: newline-delimited lines with a
 * max token size (a longer line fails with "bufio.Scanner: token too long").
 * readLine resolves the next line, or null on clean EOF (a final partial line
 * is still delivered, like Scanner's last token); it rejects on stream error.
 */
export class LineScanner {
  private buf: Buffer = Buffer.alloc(0);
  private pending: string[] = [];
  private waiters: Array<{ resolve: (line: string | null) => void; reject: (err: Error) => void }> = [];
  private error: Error | null = null;
  private ended = false;

  constructor(
    r: Readable,
    private maxBytes: number,
  ) {
    r.on("data", (chunk: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      this.drain();
    });
    r.on("end", () => {
      this.ended = true;
      this.drain();
    });
    r.on("error", (err: Error) => {
      this.error = err;
      this.ended = true;
      this.drain();
    });
  }

  private emit(line: string): void {
    const w = this.waiters.shift();
    if (w) w.resolve(line);
    else this.pending.push(line);
  }

  private fail(err: Error): void {
    this.error = err;
    this.ended = true;
    const ws = this.waiters.splice(0);
    for (const w of ws) w.reject(err);
  }

  private drain(): void {
    for (;;) {
      const idx = this.buf.indexOf(0x0a);
      if (idx >= 0) {
        const line = this.buf.subarray(0, idx);
        this.buf = this.buf.subarray(idx + 1);
        if (line.length > this.maxBytes) {
          this.fail(new Error("bufio.Scanner: token too long"));
          return;
        }
        this.emit(line.toString("utf8"));
        continue;
      }
      if (this.buf.length > this.maxBytes) {
        this.fail(new Error("bufio.Scanner: token too long"));
        return;
      }
      if (this.ended) {
        if (this.buf.length > 0) {
          // The final token may arrive without a trailing newline.
          const line = this.buf.toString("utf8");
          this.buf = Buffer.alloc(0);
          this.emit(line);
          continue;
        }
        const ws = this.waiters.splice(0);
        for (const w of ws) {
          if (this.error) w.reject(this.error);
          else w.resolve(null);
        }
        return;
      }
      return;
    }
  }

  /** Reads one line (without the newline). Resolves null on clean EOF. */
  readLine(): Promise<string | null> {
    const p = this.pending.shift();
    if (p !== undefined) return Promise.resolve(p);
    if (this.error) return Promise.reject(this.error);
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }
}

/** rpcError is a JSON-RPC error object. Shared with http.ts (Go defines it in stdio.go). */
export interface rpcError {
  code: number;
  message: string;
}

class StdioConn implements Conn {
  private cmd: ChildProcess;
  private stdin: Writable;
  private lines: LineScanner;
  private spillDirValue: string;

  // callMu serializes a whole request/response round trip: it owns the stream.
  // nextID rides with it because ids are only meaningful within one round trip.
  private callMu = new Mutex();
  private nextID = 0;

  // stateMu guards closed, and is deliberately *not* callMu. A single mutex
  // deadlocks teardown: call() holds it across a blocking read, so stop() —
  // which is how a hung server is supposed to be interrupted — would wait on
  // the very read it is meant to unblock. The handshake timeout could then
  // never fire, and a server that accepts stdin without ever replying would
  // hang the handshake, and with it boot, forever.
  private stateMu = new Mutex();
  private closed = false;

  // done resolves when the server process has exited and been reaped; waitErr
  // holds why. Exactly one listener learns the outcome (the exit/error
  // handlers below), so stop() and the crash watchdog can both await it
  // without racing on a second Wait — and a server that dies is reaped rather
  // than left a zombie.
  private done: Promise<void>;
  private resolveDone!: () => void;
  private waitErr: Error | null = null;

  constructor(cmd: ChildProcess, stdin: Writable, stdout: Readable, spillDir: string) {
    this.cmd = cmd;
    this.stdin = stdin;
    this.lines = new LineScanner(stdout, scannerMaxBytes);
    this.spillDirValue = spillDir;
    this.done = new Promise<void>((resolve) => {
      this.resolveDone = resolve;
    });
    cmd.once("exit", (code, signal) => {
      this.waitErr = exitError(code, signal);
      this.resolveDone();
    });
    cmd.once("error", (err) => {
      this.waitErr = err;
      this.resolveDone();
    });
    // Write errors are reported through the write callback; keep a noop
    // listener so a late stream error never crashes the process.
    stdin.on("error", () => {});
  }

  // exited resolves when the MCP server process exits, for any reason.
  exited(): Promise<void> {
    return this.done;
  }

  spillDir(): string {
    return this.spillDirValue;
  }

  // stoppedDeliberately reports whether the exit followed a stop() rather than
  // a crash, so a watchdog can tell shutdown from failure.
  async stoppedDeliberately(): Promise<boolean> {
    return this.stateMu.withLock(() => this.closed);
  }

  // isClosed reports whether stop() has run.
  private async isClosed(): Promise<boolean> {
    return this.stateMu.withLock(() => this.closed);
  }

  // call sends a JSON-RPC request and returns the raw result, skipping any
  // notifications (messages with no id) that arrive before the response.
  //
  // The signal bounds the round trip, but stdio cannot abandon one in-flight
  // request and resynchronize: the reply has no framing to skip past, so a
  // request given up on would leave the next call reading someone else's
  // answer. Cancellation therefore tears the connection down — the server is
  // killed and whoever watches exited() follows it out — which is a loud,
  // correct failure rather than a stream silently out of step. HTTP has real
  // per-request cancellation and does not need this.
  async call(signal: AbortSignal | undefined, method: string, params: unknown): Promise<unknown> {
    const done = this.roundTrip(method, params);
    if (!signal) return done;
    const aborted = new Promise<never>((_, reject) => {
      const onAbort = () => reject(new Error(ctxErrText(signal)));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([done, aborted]);
    } catch (err) {
      if (signal.aborted) {
        // stop() takes only stateMu, so it can interrupt a read blocked under
        // callMu — the whole reason those are separate locks.
        void this.stop(); // best-effort teardown of a hung server
        throw new Error(`MCP ${method}: ${ctxErrText(signal)}`);
      }
      throw err;
    }
  }

  private async roundTrip(method: string, params: unknown): Promise<unknown> {
    return this.callMu.withLock(async () => {
      if (await this.isClosed()) {
        throw new Error("MCP server stopped");
      }

      this.nextID += 1;
      const req: Record<string, unknown> = { jsonrpc: "2.0", id: this.nextID, method };
      if (hasParams(params)) req.params = params;

      const data = goMarshal(req);
      try {
        await this.writeAll(data + "\n");
      } catch (err) {
        throw new Error(`write request: ${(err as Error).message}`);
      }

      for (;;) {
        let line: string | null;
        try {
          line = await this.lines.readLine();
        } catch (err) {
          throw new Error(`read response: ${(err as Error).message}`);
        }
        if (line === null) {
          throw new Error("MCP server closed stdout");
        }
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch (err) {
          throw new Error(`unmarshal response: ${(err as Error).message}`);
        }
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
          throw new Error("unmarshal response: json: cannot unmarshal value into Go value of type struct");
        }
        const msg = raw as { id?: unknown; result?: unknown; error?: rpcError | null; method?: unknown };
        // Skip anything that is not a reply to us. A notification has no id; a
        // server→client *request* (sampling, roots) has both an id and a method,
        // and without the method check it would be mistaken for our response and
        // return a nil result. We advertise no capabilities, so a well-behaved
        // server sends neither — but a reply frame is the wrong place to be
        // trusting.
        if (msg.method !== undefined && msg.method !== null && msg.method !== "") {
          continue;
        }
        if (msg.id === undefined || msg.id === null) {
          continue; // a notification, not our reply
        }
        if (msg.error !== undefined && msg.error !== null) {
          throw new Error(`MCP error ${msg.error.code}: ${msg.error.message}`);
        }
        return msg.result;
      }
    });
  }

  // notify sends a JSON-RPC notification: no id, no response expected. The MCP
  // handshake requires exactly one (notifications/initialized).
  async notify(method: string, params: unknown): Promise<void> {
    await this.callMu.withLock(async () => {
      if (await this.isClosed()) {
        throw new Error("MCP server stopped");
      }
      const notif: Record<string, unknown> = { jsonrpc: "2.0", method };
      if (hasParams(params)) notif.params = params;
      // Like Go's raw Write error return, the write error propagates unwrapped.
      await this.writeAll(goMarshal(notif) + "\n");
    });
  }

  private async writeAll(data: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.stdin.write(data, (err) => (err ? reject(err) : resolve()));
    });
  }

  // stop closes stdin and waits for the server to exit.
  async stop(): Promise<Error | null> {
    const wasClosed = await this.stateMu.withLock(() => {
      const c = this.closed;
      this.closed = true;
      return c;
    });
    if (!wasClosed) {
      this.stdin.end(); // best-effort; closing stdin is how an MCP server is asked to exit
    }
    if (wasClosed) {
      await this.done;
      return this.waitErr;
    }

    // Closing stdin is a request, not a guarantee. An `npx` server is a shell
    // wrapping npm wrapping node, and that tree does not reliably exit when its
    // stdin goes away — leaving one orphaned process per daemon restart, which
    // is exactly what accumulated in testing. Kill after a grace period, the same
    // escalation the plugin manager applies to plugins themselves.
    const grace = new Promise<"grace">((resolve) => {
      const t = setTimeout(() => resolve("grace"), stdioStopGraceMs);
      if (typeof t.unref === "function") t.unref();
    });
    const winner = await Promise.race([this.done.then(() => "done" as const), grace]);
    if (winner === "grace") {
      this.killGroup();
      await this.done;
    }
    // The direct child has been reaped, but a grandchild in the same group can
    // still be alive — `npx` exits while node keeps running. Sweep the group
    // either way, including on the clean path.
    this.killGroup();
    return this.waitErr;
  }

  // killGroup signals the server's whole process group. Negating the pid is what
  // makes it a group signal; it is a no-op once everything has exited.
  private killGroup(): void {
    if (this.cmd.pid) {
      killGroup(this.cmd.pid);
    }
  }
}

// exitError mirrors what cmd.Wait() returns: null on a clean exit, otherwise
// "exit status N" or "signal: SIGKILL".
function exitError(code: number | null, signal: string | null): Error | null {
  if (code === 0 && !signal) return null;
  if (signal) return new Error(`signal: ${signal}`);
  return new Error(`exit status ${code}`);
}

// dialStdio spawns the MCP server and sets up its stdio pipes. env is the extra
// environment for the server process, on top of this process's own.
export function dialStdio(command: string, args: string[], env: string[], opts: ConnOption[] = []): Promise<Conn> {
  return dialStdioEnv(command, args, [...environList(), ...env], opts);
}

// dialStdioEnv is dialStdio with full control of the child's environment. The
// plugin manager uses it to spawn an [[mcp.server]] with the sanitized host env
// rather than the daemon's own (unsanitized) one.
export async function dialStdioEnv(
  command: string,
  args: string[],
  env: string[],
  opts: ConnOption[] = [],
): Promise<Conn> {
  const cfg = applyConnOpts(opts);
  const cmd = spawn(command, args, {
    env: envListToRecord(env),
    stdio: ["pipe", "pipe", "inherit"],
    // setProcGroup: the server goes in its own process group so the whole tree
    // can be signalled as one. `npx foo` is sh → npm → node: killing the
    // direct child leaves the node process running, and it accumulates one
    // orphan per daemon restart.
    detached: true,
  });
  // The server's own stderr is worth keeping: it is where an MCP server
  // explains why it refused to start, and it lands in the daemon's log
  // (stdio[2] = "inherit" above).

  // cmd.Start() fails synchronously in Go; in Node a spawn failure arrives as
  // an async "error" event, so wait for "spawn" or "error" to keep the
  // dial-time failure where the Go caller expects it.
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      cleanup();
      reject(new Error(`start MCP server ${JSON.stringify(command)}: ${err.message}`));
    };
    const onSpawn = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      cmd.off("spawn", onSpawn);
      cmd.off("error", onError);
    };
    cmd.once("spawn", onSpawn);
    cmd.once("error", onError);
    cmd.on("error", () => {}); // late errors are handled by the conn's exit watcher
  });

  return new StdioConn(cmd, cmd.stdin!, cmd.stdout!, cfg.spillDir);
}

/** environList is os.Environ() as "KEY=VALUE" strings. */
function environList(): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) out.push(`${k}=${v}`);
  }
  return out;
}

// envListToRecord converts a "KEY=VALUE" list to the record spawn expects.
// Like Go's exec env handling, a later entry wins on duplicate keys.
function envListToRecord(list: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const kv of list) {
    const i = kv.indexOf("=");
    if (i < 0) env[kv] = "";
    else env[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return env;
}
