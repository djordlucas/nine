// Port of internal/plugin/mcpclient.go.
//
// mcpClient reaches a plugin process that speaks MCP streamable HTTP on its
// Unix socket (adr/modular_nine.md, R-PLUG.16): the manager handshakes MCP
// first and only falls back to the legacy envelope. It maps the plugin
// contract's methods onto MCP: plugin.call becomes tools/call with the tool's
// bare name (first-party tools are never prefixed, §9.9). Jobs are not part of
// MCP's core, so an MCP plugin advertises async_jobs: false and the job methods
// fail closed, exactly as the old bridge declared.

import type { ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";

import { log } from "../util/logger.js";
import { CallTimeoutMs } from "../mcp/mcp.js";
import { callTool, type Conn } from "../mcp/client.js";
import { contextWithRequestID, newRequestID, requestIDFromContext } from "../mcp/requestid.js";
import { sprintf, withTimeout, type CallRequest, type CallResult } from "./contract.js";
import { isStopSignalErr, stopGrace, type ProcWatch } from "./process.js";

// goTypeName approximates Go's %T for the unexpected-params error.
function goTypeName(v: unknown): string {
  if (typeof v === "object" && v !== null && v.constructor !== undefined) {
    return v.constructor.name;
  }
  return typeof v;
}

export class MCPClient {
  name: string; // plugin name, for log correlation
  cmd: ChildProcess | null;
  watch: ProcWatch | null; // the single reaper for cmd; see ProcWatch
  socketPath: string;
  conn: Conn;
  // Go atomic.Bool: stop() checks-and-sets synchronously, so exactly one caller
  // proceeds (JS is single-threaded between awaits).
  stopped = false;

  constructor(
    name: string,
    socketPath: string,
    cmd: ChildProcess | null,
    watch: ProcWatch | null,
    conn: Conn,
  ) {
    this.name = name;
    this.cmd = cmd;
    this.watch = watch;
    this.socketPath = socketPath;
    this.conn = conn;
  }

  // call implements pluginClient.
  async call(signal: AbortSignal | undefined, method: string, params: unknown): Promise<unknown> {
    if (this.stopped) {
      throw new Error("plugin stopped");
    }
    switch (method) {
      case "plugin.call": {
        if (typeof params !== "object" || params === null || !("tool" in params)) {
          throw new Error(sprintf("plugin.call: unexpected params type %s", goTypeName(params)));
        }
        const req = params as CallRequest;
        // Ensure a trace ID on the signal; the socket transport carries it as
        // X-Nine-Request-ID so one ID greps across daemon and plugin logs.
        let id = requestIDFromContext(signal);
        if (id === "") {
          id = newRequestID();
          signal = contextWithRequestID(signal, id);
        }
        log.debug("plugin call", "plugin", this.name, "method", "tools/call", "tool", req.tool, "request_id", id);
        // The daemon's signal carries task_timeout, and a call bounded by nothing
        // is how one hung server wedges every later call to it.
        signal = withTimeout(signal, CallTimeoutMs);
        const out = await callTool(signal, this.conn, req.tool, req.args);
        // Go: json.Marshal(CallResult{Output: out}) — the wire keys are output/job_id.
        return { output: out } as CallResult;
      }
      case "plugin.job_status":
      case "plugin.job_cancel":
        throw new Error("plugin does not support jobs");
      default:
        throw new Error(sprintf("method not found: %s", method));
    }
  }

  // stop tears down the MCP connection and then the plugin process, mirroring
  // httpClient.stop. Idempotent. A null cmd means the connection owns the process
  // (a spawned stdio MCP server) or owns none (a hosted one) — conn.stop() is
  // the whole stop in both cases.
  async stop(): Promise<Error | null> {
    if (this.stopped) {
      return null;
    }
    this.stopped = true;
    await this.conn.stop().catch(() => null); // best-effort; for stdio this kills and reaps the server

    if (this.cmd === null) {
      return null;
    }

    if (this.cmd.pid !== undefined) {
      this.cmd.kill("SIGTERM"); // best-effort; fall through to wait/kill
    }

    const watch = this.watch!; // cmd and watch are always set together
    const done = watch.wait();
    const TIMEOUT = Symbol("timeout");
    let err: Error | null | typeof TIMEOUT = await Promise.race([
      done,
      new Promise<typeof TIMEOUT>((resolve) => setTimeout(() => resolve(TIMEOUT), stopGrace)),
    ]);
    if (err === TIMEOUT) {
      this.cmd.kill("SIGKILL"); // best-effort
      err = await done;
    }

    if (this.socketPath !== "") {
      await rm(this.socketPath, { force: true }).catch(() => {}); // best-effort socket cleanup
    }

    // We asked the process to stop, so an exit caused by our own SIGTERM/SIGKILL
    // is a clean stop, not a failure (a plugin need not trap SIGTERM).
    if (isStopSignalErr(err)) {
      return null;
    }
    return err;
  }
}

export function newMCPClient(
  name: string,
  socketPath: string,
  cmd: ChildProcess | null,
  watch: ProcWatch | null,
  conn: Conn,
): MCPClient {
  return new MCPClient(name, socketPath, cmd, watch, conn);
}
