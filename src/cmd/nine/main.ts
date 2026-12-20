// Port of cmd/nine/main.go — the nine CLI entrypoint. The child-process
// subcommands (mcp serve, indexer-worker, supervisor-worker, api serve) are
// dispatched before the logger and config are touched, so none of the
// process-wide startup below ever runs in a child.
import fs from "node:fs";
import path from "node:path";

import { mcpNames, serveMCP } from "../../builtins/builtins.js";
// TS2307 until the cli package is ported (concurrent agent).
import { newCLI } from "../../cli/index.js";
import { loadDefault } from "../../config/index.js";
import { SocketEnv, TransportEnv, TransportStdio } from "../../mcp/server.js";
import { log, setJSON, setLevel, setOutput, type LogLevel } from "../../util/logger.js";
import { applyPatches } from "../../util/patch.js";
// Pull in every package barrel so their deferred prototype patches register,
// then flush them once the whole module graph has evaluated.
import "../../memory/index.js";
import "../../runtime/index.js";
import "../../api/index.js";
applyPatches();
import { serveAPIAndExit, apiServeArgs } from "./api.js";
import { runDaemon } from "./daemon.js";
import { indexerWorkerAndExit, indexerWorkerArgs } from "./indexer_worker.js";
import { supervisorWorkerAndExit, supervisorWorkerArgs } from "./supervisor_worker.js";

// Version is the release version. It is overridden at build time via
// -ldflags "-X main.Version=$(VERSION)" (see the Makefile); the default below
// applies to plain `go build` / `go run` invocations.
export let Version = "dev";

// errText renders an error the way fmt.Fprintln(os.Stderr, err) prints it: the
// message, without the Error prefix String(err) would add.
export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2); // os.Args[1:]

  // An MCP-serving built-in child does one thing and nothing else. Dispatch it
  // before the logger and the config are touched, so none of the process-wide
  // startup below ever runs in a plugin: see serveMCPAndExit for why each
  // piece of it is inappropriate there (spec/contracts/plugin.md R-PLUG.13).
  const [mcpName, isServe] = mcpServeArgs(args);
  if (isServe) {
    await serveMCPAndExit(mcpName); // never returns
    return;
  }

  // The indexer child (P4): a long-lived journal follower that forwards
  // turn_end events to the daemon's index_turn verb.
  if (indexerWorkerArgs(args)) {
    await indexerWorkerAndExit(); // never returns
    return;
  }

  // The supervisor child (P4): consumes supervisor journal events.
  if (supervisorWorkerArgs(args)) {
    await supervisorWorkerAndExit(); // never returns
    return;
  }

  // API server mode: `nine api serve` starts the HTTP API server as a
  // separate process that communicates with the daemon via Unix socket.
  if (apiServeArgs(args)) {
    await serveAPIAndExit(); // never returns
    return;
  }

  setupLogger(args.length > 0 && args[0] === "daemon");

  let cfg;
  try {
    cfg = await loadDefault();
  } catch (err) {
    // A config Nine cannot understand is a stop, not a warning: running on
    // defaults would look like a clean boot while silently dropping every
    // setting the operator wrote.
    process.stderr.write("nine: " + errText(err) + "\n");
    process.exit(1);
  }

  const c = newCLI(process.argv[1] ?? ""); // os.Args[0]
  c.version = Version;
  c.startDaemon = runDaemon;

  const err = await c.run(args, cfg);
  if (err) {
    process.stderr.write(errText(err) + "\n");
    process.exit(1);
  }
}

void main();

// mcpServeArgs reports whether argv invokes `nine mcp serve [name]`, and the
// name if one was given. A bare `mcp serve` still reports true so the missing
// name is answered by serveMCPAndExit — which knows the MCP-servable roster —
// rather than falling through to the CLI.
function mcpServeArgs(args: string[]): [name: string, isServe: boolean] {
  if (args.length >= 2 && args[0] === "mcp" && args[1] === "serve") {
    if (args.length >= 3) {
      return [args[2]!, true];
    }
    return ["", true];
  }
  return ["", false];
}

// serveMCPAndExit runs one MCP-serving built-in and never returns. It is the
// whole of what an `nine mcp serve <name>` child process does; see
// servePluginAndExit for why a plugin child must not run the ordinary startup.
async function serveMCPAndExit(name: string): Promise<void> {
  // slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, nil)))
  setOutput(process.stderr);
  setJSON(false);
  setLevel("info");

  // Fail closed outside the daemon. An MCP-serving built-in is only ever
  // spawned by the plugin manager, which allocates the socket first; with no
  // socket and no stdio opt-in there is nothing to serve and no caller to
  // answer. mcp.Serve enforces this too.
  const stdio = process.env[TransportEnv] === TransportStdio;
  if (!stdio && (process.env[SocketEnv] ?? "") === "") {
    process.stderr.write(
      `nine mcp serve: ${SocketEnv} is not set — this subcommand is spawned by the daemon, not run directly (set ${TransportEnv}=${TransportStdio} to serve over stdio)\n`,
    );
    process.exit(1);
  }
  if (name === "") {
    process.stderr.write(`usage: nine mcp serve <${mcpNames().join("|")}>\n`);
    process.exit(1);
  }
  const err = await serveMCP(name, Version);
  if (err) {
    process.stderr.write(errText(err) + "\n");
    process.exit(1);
  }
  process.exit(0);
}

// setupLogger configures the global logger. The daemon's log is its
// account of itself; a client command (`nine status`, which the container's
// health check runs every 30 seconds) logs only warnings, to stderr, and never
// touches the file, so it neither floods the daemon's log nor creates the file
// as a user the daemon cannot write as.
//
// The daemon's log destination (in priority order):
//  1. NINE_LOG_FILE=off  → stderr only (disables file logging)
//  2. default             → <binary-dir>/nine.log (appended)
//
// The file is a best-effort default: if it cannot be opened — an installed
// binary in a directory the user cannot write to is the common case — this
// silently falls back to stderr, so the stderr case is not only the explicit
// opt-out.
//
// Other env vars:
//
//	NINE_LOG_LEVEL=debug   verbose output
//	NINE_LOG_FORMAT=json   machine-readable JSON
function setupLogger(daemon: boolean): void {
  let level: LogLevel = daemon ? "info" : "warn";
  const v = process.env.NINE_LOG_LEVEL;
  if (v !== undefined && v !== "") {
    const l = parseLogLevel(v);
    if (l !== null) {
      level = l;
    }
  }

  let w: NodeJS.WritableStream = process.stderr;

  if (daemon && process.env.NINE_LOG_FILE !== "off") {
    // os.Executable() is process.execPath; the log file is opened O_CREATE|
    // O_APPEND|O_WRONLY, 0600 and stays open for the process lifetime.
    try {
      const logPath = path.join(path.dirname(process.execPath), "nine.log");
      const fd = fs.openSync(logPath, fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_WRONLY, 0o600);
      w = fs.createWriteStream(logPath, { fd });
    } catch {
      // fall back to stderr
    }
  }

  setLevel(level);
  setOutput(w);
  setJSON(process.env.NINE_LOG_FORMAT === "json");
  if (daemon) {
    log.info("nine", "version", Version);
  }
}

// parseLogLevel is slog.Level.UnmarshalText for the four levels Nine uses:
// case-insensitive name with an optional +N/-N offset (the offset does not
// change which of the four levels the name maps to). Returns null when Go
// would return an error, in which case the caller keeps the current level.
function parseLogLevel(v: string): LogLevel | null {
  const m = /^(debug|info|warn|error)(?:[+-]\d+)?$/i.exec(v);
  if (!m) return null;
  return m[1]!.toLowerCase() as LogLevel;
}
