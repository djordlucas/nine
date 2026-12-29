// Port of wasmrunner/main.go — Command nine-wasm-runner, the wasm-runner child
// process of adr/wasm-agents.md. In Go this was the single cgo artifact
// embedding wasmtime, hosting every Wasm module instance; the daemon spawned
// it like a `nine agent-worker` child, the first line on its stdin was a
// handshake carrying the agent module bytes, after which the runner bridged
// the daemon's Unix socket to the module's stdio, one NDJSON protocol
// message per line.
//
// In this port the runner is a Node.js process running the module in-process
// (see host.ts): node:wasi + WebAssembly instantiate it, and because node:wasi
// takes stdio as file descriptors, the daemon socket's fd is handed to the
// module as its stdin/stdout directly — the bridge IS the socket, so the
// module speaks the daemon protocol over protocol.Client.connectIO with no
// FIFO pumps (wasmtime needed FIFO paths; node:wasi does not). The daemon
// (nine) never links a Wasm runtime: it spawns this entrypoint instead.

import net from "node:net";
import { parseArgs } from "node:util";

import { runInheritWithLimit, runWithLimit } from "./host.js";

// handshake is the first line the daemon writes to the runner's stdin.
interface Handshake {
  module_b64: string;
  format: string; // "wasip1" (core module) | "wasip2" (component)
  max_memory_mb?: number; // 0 = default; [agents] max_memory_mb maps to the instance's linear-memory cap
}

// errText renders an error the way fmt.Fprintln(os.Stderr, err) prints it: the
// message, without the Error prefix String(err) would add.
function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// writeStderr writes to stderr and resolves once flushed — Go's stderr writes
// are unbuffered, so its os.Exit right after Fprintln loses nothing; Node's
// pipe writes are async, so the port must flush before process.exit.
function writeStderr(msg: string): Promise<void> {
  return new Promise((resolve) => {
    process.stderr.write(msg, () => resolve());
  });
}

interface Flags {
  socket: string;
  listen: string;
  oneshot: boolean;
  tool: boolean;
  agentID: string;
  role: string;
  parent: string;
}

// parseFlags emulates Go's flag package for the runner's flags: Go accepts
// -flag and --flag alike, so single-dash long flags are normalized to --flag
// before util.parseArgs sees them. Like Go's flag.Parse, parsing stops at the
// first positional (which the daemon never sends); extras are ignored.
// Throws on unknown flags (Go's flag.CommandLine is ExitOnError).
function parseFlags(argv: string[]): Flags {
  const normalized = argv.map((a) =>
    a.startsWith("-") && !a.startsWith("--") && a.length > 1 ? "-" + a : a,
  );
  const { values } = parseArgs({
    args: normalized,
    allowPositionals: true,
    strict: true,
    options: {
      socket: { type: "string", default: "" },
      listen: { type: "string", default: "" },
      oneshot: { type: "boolean", default: false },
      tool: { type: "boolean", default: false },
      "agent-id": { type: "string", default: "" },
      role: { type: "string", default: "" },
      parent: { type: "string", default: "" },
    },
  });
  return {
    socket: values.socket ?? "",
    listen: values.listen ?? "",
    oneshot: values.oneshot ?? false,
    tool: values.tool ?? false,
    agentID: values["agent-id"] ?? "",
    role: values.role ?? "",
    parent: values.parent ?? "",
  };
}

// socketFd returns the fd of a connected socket. net.Socket keeps it on the
// internal handle (there is no public getter); a connected AF_UNIX socket fd
// is a valid WASI stdin/stdout fd, which is what lets the module's stdio be
// the daemon socket itself.
function socketFd(sock: net.Socket): number {
  const handle = (sock as unknown as { _handle?: { fd?: unknown } })._handle;
  const fd = handle?.fd;
  if (typeof fd !== "number") throw new Error("daemon socket has no file descriptor");
  return fd;
}

// readHandshake reads the module handshake from stdin: Go's
// json.NewDecoder(bufio.NewReader(os.Stdin)).Decode(&hs) reads exactly one
// JSON value; the daemon always writes it as a single line (hs + '\n'), so
// the first line is the value and anything after it is left unread.
function readHandshake(): Promise<Handshake> {
  return new Promise<Handshake>((resolve, reject) => {
    const stdin = process.stdin;
    let buf = "";
    let settled = false;
    const cleanup = (): void => {
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
      stdin.removeListener("error", onError);
      stdin.pause();
    };
    const onData = (chunk: Buffer | string): void => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      if (settled) return;
      settled = true;
      cleanup();
      const line = buf.slice(0, nl);
      try {
        resolve(JSON.parse(line) as Handshake);
      } catch (err) {
        reject(new Error(`read module handshake: ${errText(err)}`));
      }
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const rest = buf.trim();
      if (rest === "") {
        reject(new Error("read module handshake: EOF"));
        return;
      }
      try {
        resolve(JSON.parse(rest) as Handshake);
      } catch (err) {
        reject(new Error(`read module handshake: ${errText(err)}`));
      }
    };
    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`read module handshake: ${errText(err)}`));
    };
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onError);
    stdin.resume();
  });
}

// decodeBase64Std decodes with Go base64.StdEncoding semantics. Buffer.from
// is lenient (it skips invalid characters), so validate the alphabet first to
// keep the "decode module: illegal base64 data at input byte N" failure.
function decodeBase64Std(s: string): Uint8Array {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ok =
      (c >= 65 && c <= 90) || // A-Z
      (c >= 97 && c <= 122) || // a-z
      (c >= 48 && c <= 57) || // 0-9
      c === 43 || // +
      c === 47 || // /
      (c === 61 && i >= s.length - 2); // = padding only at the very end
    if (!ok) throw new Error(`illegal base64 data at input byte ${i}`);
  }
  if (s.length % 4 !== 0) throw new Error(`illegal base64 data at input byte ${s.length - (s.length % 4)}`);
  return new Uint8Array(Buffer.from(s, "base64"));
}

// runListen is the wasm-plugin mode (adr/wasm-agents.md P3): the module cannot
// bind a socket itself (WASI has none), so the runner listens on the plugin
// socket the daemon allocated and bridges the accepted connection to the
// module's stdio.
async function runListen(listenPath: string): Promise<Error | null> {
  const server = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(listenPath, () => resolve());
    });
  } catch (err) {
    return new Error(`listen ${listenPath}: ${errText(err)}`);
  }
  let conn: net.Socket;
  try {
    conn = await new Promise<net.Socket>((resolve, reject) => {
      server.once("connection", (c) => resolve(c));
      server.once("error", reject);
    });
  } catch (err) {
    server.close();
    return new Error(`accept: ${errText(err)}`);
  }
  try {
    return await bridge(conn, null);
  } finally {
    conn.destroy();
    server.close();
  }
}

async function run(socketPath: string, moduleArgs: string[], forwardPid = false): Promise<Error | null> {
  const conn = net.connect(socketPath);
  try {
    await new Promise<void>((resolve, reject) => {
      conn.once("connect", () => resolve());
      conn.once("error", reject);
    });
  } catch (err) {
    return new Error(`dial daemon socket: ${errText(err)}`);
  }
  try {
    return await bridge(conn, moduleArgs, forwardPid);
  } finally {
    conn.destroy();
  }
}

// bridge reads the module handshake from stdin, runs the module, and bridges
// the connection to the module's stdio, one protocol message per line.
//
// The Go version bridged socket <-> FIFO <-> module because wasmtime wires
// WASI stdio through file paths (both FIFO openers had to run "in goroutines"
// first since opening a FIFO blocks until the other end exists). node:wasi
// instead takes stdio as file descriptors, and a connected AF_UNIX socket fd
// is directly usable as WASI stdin/stdout, so the module's stdio is bridged
// to the daemon socket by handing it the socket's fd — same wire behavior
// (NDJSON per line, both directions, in both agent and plugin modes), with
// the socket's own buffering replacing the FIFO pumps. wasi.start() blocks
// the event loop while the module runs, which is fine: nothing else in this
// process needs the loop, the module itself owns the socket.
async function bridge(conn: net.Socket, moduleArgs: string[] | null, forwardPid = false): Promise<Error | null> {
  try {
    // 1. Handshake: the daemon passes the module over stdin.
    const hs = await readHandshake();
    // 2. Module bytes.
    let moduleBytes: Uint8Array;
    try {
      moduleBytes = decodeBase64Std(hs.module_b64);
    } catch (err) {
      return new Error(`decode module: ${errText(err)}`);
    }
    // 3./4. Bridge + run: the module's stdin/stdout are the daemon socket's
    // fd (stderr stays the runner's own, like wasi_config_inherit_stderr).
    const fd = socketFd(conn);
    const memLimitBytes = (hs.max_memory_mb ?? 0) * 1024 * 1024;
    // The agent identity flags are forwarded to the module as its WASI argv
    // (moduleArgs is null in listen mode; host.run defaults argv to ["agent"]).
    const args = moduleArgs ?? [];
    // wasip1 modules define -pid (the runner's own, since a WASI module's
    // os.Getpid is 0); the wasip2 component build does not, so it is only
    // appended for wasip1.
    if (forwardPid && hs.format !== "wasip2") {
      args.push("--pid", String(process.pid));
    }
    await instantiateAndRun(hs.format, moduleBytes, fd, fd, memLimitBytes, args);
    return null;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

// instantiateAndRun runs the module with WASI stdio on the given fds. args
// are forwarded as the module's WASI argv.
function instantiateAndRun(
  format: string,
  moduleBytes: Uint8Array,
  stdinFd: number,
  stdoutFd: number,
  memLimitBytes: number,
  args: string[],
): Promise<void> {
  return runWithLimit(format, moduleBytes, stdinFd, stdoutFd, memLimitBytes, ...args);
}

// runOneshot is the go_run mode (adr/wasm-agents.md §4): the daemon spawns the
// runner per call, hands the module over stdin, and captures the runner's
// stdout — which is the module's stdout (WASI stdio inherited).
async function runOneshot(): Promise<Error | null> {
  let hs: Handshake;
  let moduleBytes: Uint8Array;
  try {
    hs = await readHandshake();
    moduleBytes = decodeBase64Std(hs.module_b64);
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
  const [code, err] = await runInheritWithLimit(hs.format, moduleBytes, (hs.max_memory_mb ?? 0) * 1024 * 1024);
  if (err) return err;
  if (code !== 0) {
    process.exit(code);
  }
  return null;
}

async function main(): Promise<void> {
  let flags: Flags;
  try {
    flags = parseFlags(process.argv.slice(2)); // os.Args[1:]
  } catch (err) {
    // Go's flag.CommandLine is ExitOnError: bad flags exit 2.
    await writeStderr(`nine-wasm-runner: ${errText(err)}\n`);
    process.exit(2);
  }
  const { socket, listen, oneshot, tool, agentID, role, parent } = flags;
  if (socket === "" && listen === "" && !oneshot && !tool) {
    await writeStderr(
      "nine-wasm-runner: --socket, --listen or --oneshot is required — this binary is spawned by the daemon, not run directly\n",
    );
    process.exit(2);
  }
  const moduleArgs = ["agent"];
  for (const [key, value] of [
    ["--agent-id", agentID],
    ["--role", role],
    ["--parent", parent],
  ] as const) {
    if (value !== "") {
      moduleArgs.push(key, value);
    }
  }
  // Under wasip2 the module's os.Getpid() is 0 (WASI exposes no pid), so in
  // agent mode the runner forwards its own — the daemon requires a pid on
  // register. The shipped wasip2 component build does not define the -pid
  // flag (its flag set is smaller), so --pid is appended only for wasip1,
  // after the handshake reveals the format (see bridge). Tool modules get no
  // --pid: they are model-written and may not parse it.
  const forwardPid = !tool;
  let err: Error | null;
  if (oneshot) {
    err = await runOneshot();
  } else if (listen !== "") {
    err = await runListen(listen);
  } else if (tool) {
    // The tool's run input arrives in the environment (argv would cap it);
    // forward it as the module's last argv entry.
    const toolArgs = ["tool", ...moduleArgs];
    const input = process.env.NINE_TOOL_INPUT;
    if (input !== undefined && input !== "") {
      toolArgs.push(input);
    }
    err = await run(socket, toolArgs, false);
  } else {
    err = await run(socket, moduleArgs, forwardPid);
  }
  if (err) {
    await writeStderr(`nine-wasm-runner: ${errText(err)}\n`);
    process.exit(1);
  }
  // Go's main returning exits 0; Node would otherwise stay alive on the open
  // stdin/socket handles.
  process.exit(0);
}

main().catch(async (err: unknown) => {
  await writeStderr(`nine-wasm-runner: ${errText(err)}\n`);
  process.exit(1);
});
