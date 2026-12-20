// Port of internal/builtins/shell.go.
//
// In the Go repo plugins/shell was a prebuilt Go binary; in this port the shell
// builtin is this TS implementation, served in-process over MCP exactly like
// the Go `nine mcp serve shell` child.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";

import { goMarshal } from "../mcp/mcp.js";
import { serve, type Handler, type ServerTool } from "../mcp/server.js";
import { invalidArgs, schema, withTimeout, type ToolDefinition } from "../plugin/contract.js";
import { checkCommand } from "./shell_security.js";

// shellTool is the `shell` tool definition, shared by the serve paths over MCP
// (`nine mcp serve shell`). The tool name stays bare (adr/modular_nine.md §9.9).
export function shellTool(): ToolDefinition {
  return {
    name: "shell",
    display_name: "Shell",
    description:
      "Execute a shell command and return its stdout, stderr, and exit code as JSON. Commands run in the workspace, so a relative path means the same file here as it does to read_file and write_file. Destructive commands (recursive deletion, disk formatting, sudo, force-push, etc.) are blocked unless NINE_SHELL_UNSAFE=1 is set.",
    input_schema: schema(`{
			"type":"object",
			"required":["command"],
			"properties":{
				"command":{"type":"string","description":"Shell command to execute"},
				"timeout":{"type":"integer","description":"Timeout in seconds (default 30)"}
			}
		}`),
  };
}

// serveShellMCP runs the `shell` built-in over MCP (adr/modular_nine.md): a
// single tool that executes a command through sh, with the destructive-command
// guard in shell_security.go, served by `nine mcp serve shell` on the manager's
// Unix socket by default or over stdio when NINE_MCP_TRANSPORT=stdio (§9.6).
// The legacy `nine plugin serve shell` envelope path was removed at P4.
export async function serveShellMCP(version: string): Promise<void> {
  const def = shellTool();
  const tools: ServerTool[] = [{ name: def.name, description: def.description, inputSchema: def.input_schema }];
  const handlers = new Map<string, Handler>([["shell", runShell]]);
  try {
    await serve("shell", version, tools, handlers);
  } catch (err) {
    // fmt.Fprintln(os.Stderr, err); os.Exit(1)
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  }
}

// workspaceDir returns the directory shell commands run in: the workspace the
// daemon passed down as NINE_WORKSPACE. Nine has one place it writes files, and
// a shell whose relative paths resolved somewhere else — the daemon's own
// working directory, which is wherever it was started — made `ls notes.txt`
// and `read_file("notes.txt")` disagree about which file that is.
//
// An empty or missing directory yields "", which leaves the process where it
// was: an operator running without a workspace configured keeps the old
// behavior rather than failing every command.
export async function workspaceDir(): Promise<string> {
  const root = process.env.NINE_WORKSPACE ?? "";
  if (root === "") {
    return "";
  }
  let fi;
  try {
    fi = await fs.stat(root);
  } catch {
    return "";
  }
  if (!fi.isDirectory()) {
    return "";
  }
  return root;
}

// shellArgsType is the Go anonymous struct's type name, as json.Unmarshal
// renders it in error text.
const shellArgsType = 'struct { Command string "json:\\"command\\""; Timeout int "json:\\"timeout\\"" }';

// jsonTypeName renders a JSON value the way Go's unmarshal errors name it.
function jsonTypeName(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  switch (typeof v) {
    case "boolean":
      return "bool";
    case "number":
      return "number";
    case "string":
      return "string";
    default:
      return "object";
  }
}

// isTimeoutReason reports whether an aborted signal's reason is a deadline
// (AbortSignal.timeout), the analog of ctx.Err() == context.DeadlineExceeded.
// A caller-side cancellation (task_timeout rides its own timeout signal, whose
// reason is also TimeoutError, matching Go's WithTimeout child reporting the
// parent's DeadlineExceeded) reads as a timeout; a plain cancel does not.
function isTimeoutReason(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === "TimeoutError";
}

// runShell is the `shell` tool handler: run the command through sh and return
// stdout/stderr/exit_code as JSON. (Go: runShell.)
export async function runShell(signal: AbortSignal | undefined, args: unknown): Promise<string> {
  // json.Unmarshal(args, &p) into struct { Command string; Timeout int }.
  // JSON "null" unmarshals into the zero struct without error, so a call with
  // no arguments runs an empty command rather than failing.
  let p: { command: string; timeout: number };
  if (args === null || args === undefined) {
    p = { command: "", timeout: 0 };
  } else if (typeof args !== "object" || Array.isArray(args)) {
    throw invalidArgs(
      "%v",
      `json: cannot unmarshal ${jsonTypeName(args)} into Go value of type ${shellArgsType}`,
    );
  } else {
    const rec = args as Record<string, unknown>;
    let command = "";
    let timeout = 0;
    if ("command" in rec) {
      if (typeof rec.command !== "string") {
        throw invalidArgs(
          "%v",
          `json: cannot unmarshal ${jsonTypeName(rec.command)} into Go struct field .command of type string`,
        );
      }
      command = rec.command;
    }
    if ("timeout" in rec) {
      if (typeof rec.timeout !== "number" || !Number.isInteger(rec.timeout)) {
        throw invalidArgs(
          "%v",
          `json: cannot unmarshal ${jsonTypeName(rec.timeout)} into Go struct field .timeout of type int`,
        );
      }
      timeout = rec.timeout;
    }
    p = { command, timeout };
  }
  if (p.timeout <= 0) {
    p.timeout = 30;
  }

  const checkErr = checkCommand(p.command);
  if (checkErr !== null) {
    throw checkErr;
  }

  // Derive from the caller's signal so a cancelled/timed-out task (task_timeout)
  // aborts the command, in addition to the per-call timeout.
  const ctx = withTimeout(signal, p.timeout * 1000);

  const dir = await workspaceDir();
  // Go cmd.Dir = "" inherits the process's working directory; Node wants
  // undefined for that. Go leaves stdin at the null device.
  const cmd = spawn("sh", ["-c", p.command], {
    cwd: dir === "" ? undefined : dir,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  cmd.stdout!.on("data", (c: Buffer) => stdoutChunks.push(c));
  cmd.stderr!.on("data", (c: Buffer) => stderrChunks.push(c));

  // exec.CommandContext kills the process with os.Process.Kill (SIGKILL) when
  // the context ends.
  const onAbort = (): void => {
    cmd.kill("SIGKILL");
  };
  if (ctx.aborted) onAbort();
  else ctx.addEventListener("abort", onAbort, { once: true });

  // cmd.Run(): resolve with the Wait result — a start failure comes through
  // 'error' (not an *exec.ExitError), an exit status through 'close'.
  const res = await new Promise<{ code: number | null; sig: NodeJS.Signals | null; err: Error | null }>((resolve) => {
    let settled = false;
    const done = (code: number | null, sig: NodeJS.Signals | null, err: Error | null): void => {
      if (settled) return;
      settled = true;
      resolve({ code, sig, err });
    };
    cmd.once("error", (e: Error) => done(null, null, e));
    cmd.once("close", (code: number | null, sig: NodeJS.Signals | null) => done(code, sig, null));
  });
  ctx.removeEventListener("abort", onAbort);

  let exitCode = 0;
  const failed = res.err !== null || res.code !== 0 || res.sig !== null;
  if (failed) {
    if (ctx.aborted && isTimeoutReason(ctx.reason)) {
      throw new Error(`command timed out after ${p.timeout}s`);
    }
    if (res.err !== null) {
      // Not an *exec.ExitError (spawn/start failure): Go returns it as-is.
      throw res.err;
    }
    // *exec.ExitError: ExitCode() is the exit code, or -1 when the process was
    // terminated by a signal (e.g. our own SIGKILL on caller cancellation).
    exitCode = res.code ?? -1;
  }

  const stdout = Buffer.concat(stdoutChunks).toString("utf8");
  const stderr = Buffer.concat(stderrChunks).toString("utf8");
  // Go marshals a map, whose keys come out sorted: exit_code, stderr, stdout.
  // goMarshal matches encoding/json byte-for-byte (HTML escaping included).
  return goMarshal({ exit_code: exitCode, stderr, stdout });
}
