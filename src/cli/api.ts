// Ported from internal/cli/api.go — `nine api serve|status|stop` and the
// APIClient HTTP helper. The CLI methods hang on the class from commands.ts by
// prototype assignment (commands.ts's merged CLI interface declares
// apiServe/apiStatus/apiStop).
import { spawn, type ChildProcess } from "node:child_process";
import { spawnMaybeJs, nineBin } from "../util/ids.js";
import { readFile, rm, writeFile } from "node:fs/promises";

import {
  type Config,
  DefaultAPIHost,
  DefaultAPIPort,
  getHost,
  getPort,
  getTimeoutSeconds,
} from "../config/index.js";
import { errorMessage } from "../memory/db.js";
import { CLI, atoi } from "./commands.js";
import { fprintf } from "./output.js";
import { patchClass } from "../util/patch.js";

// --- wire shapes mirrored from internal/api/apigen (api.gen.go) ---
// The api package is ported separately; only the fields this file reads are
// declared. Property names are the json tags verbatim.

export interface APIErrorDetails {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

// APIErrorResponse is the error shape every failing request returns.
export interface APIErrorResponse {
  error: APIErrorDetails;
}

// APIHealthResponse is the API server's own health, and whether it can reach the daemon.
export interface APIHealthResponse {
  daemon_connected: boolean;
  status: string;
  uptime_seconds?: number;
  version: string;
}

// APIStatusResponse is the daemon's status: uptime, active sessions and the plugin roster.
export interface APIStatusResponse {
  active_sessions?: number;
  config?: Record<string, unknown>;
  instance_name?: string;
  max_running?: number;
  memory?: unknown;
  model?: string;
  plugins?: unknown[];
  provider?: string;
  status?: string;
  tools?: unknown[];
  uptime?: string;
  version?: string;
}

// apiPIDFile is os.ExpandEnv("$HOME/.nine/api.pid").
function apiPIDFile(): string {
  return `${process.env.HOME ?? ""}/.nine/api.pid`;
}

// APIServe starts the API server process.
patchClass(() => CLI, "apiServe", async function (this: CLI, cfg: Config, flags: string[]): Promise<Error | null> {
  // Build the command to start the API server
  const args = ["api", "serve", ...flags];

  // Start the API server as a subprocess. Go re-execs os.Args[0] with
  // SysProcAttr.Setsid; here that is process.argv[1] (the main.js entry, the
  // same "os.Args[0]" main.ts passes as the binary), spawned detached in a new
  // session with stdout/stderr wired straight through.
  let cmd: ChildProcess;
  try {
    cmd = spawnMaybeJs(nineBin(), args, {
      detached: true, // Setsid: new session, no SIGHUP from the terminal
      stdio: ["ignore", process.stdout, process.stderr], // cmd.Stdout/Stderr = os.Stdout/Stderr
    });
  } catch (err) {
    return new Error(`failed to start API server: ${errorMessage(err)}`, { cause: err });
  }
  // The process runs independently; use `nine api stop` to stop it. unref lets
  // this parent exit without waiting on the child (Go never Waits either).
  cmd.unref();
  // Node reports a failed exec (ENOENT etc.) via the async "error" event, where
  // Go's cmd.Start() returns it synchronously; wait for that when pid is unset.
  if (cmd.pid === undefined) {
    const spawnErr = await new Promise<Error>((resolve) => cmd.once("error", resolve));
    return new Error(`failed to start API server: ${errorMessage(spawnErr)}`, { cause: spawnErr });
  }

  // Save PID for later cleanup
  const pidFile = apiPIDFile();
  try {
    await writeFile(pidFile, String(cmd.pid), { mode: 0o600 });
  } catch (err) {
    // Non-critical error, continue
    fprintf(this.out, "Warning: failed to write PID file: %v\n", err);
  }

  // Give it a moment to start
  await new Promise((r) => setTimeout(r, 500)); // time.Sleep(500ms)

  // Check if it's running
  if (cmd.pid === undefined) {
    return new Error("API server process is nil");
  }

  // Verify the API is responding
  const healthErr = await checkAPIHealth(cfg);
  if (healthErr) {
    // Clean up if it failed
    cmd.kill(); //nolint:errcheck
    await rm(pidFile, { force: true }); // os.Remove, error ignored
    return new Error(`API server started but is not healthy: ${healthErr.message}`, { cause: healthErr });
  }

  fprintf(this.out, "API server started successfully (PID: %d)\n", cmd.pid);
  fprintf(this.out, "Connect to: http://%s:%d\n", getHost(cfg.api), getPort(cfg.api));
  fprintf(this.out, "PID file: %s\n", pidFile);

  // Note: The process runs independently; use `nine api stop` to stop it
  return null;
});

// APIStatus returns the API server status.
patchClass(() => CLI, "apiStatus", async function (this: CLI, cfg: Config): Promise<Error | null> {
  const err = await checkAPIHealth(cfg);
  if (err) {
    fprintf(this.out, "API server is not running: %v\n", err);
    return null;
  }

  fprintf(this.out, "API server is running\n");
  fprintf(this.out, "Host: %s\n", getHost(cfg.api));
  fprintf(this.out, "Port: %d\n", getPort(cfg.api));
  fprintf(this.out, "Health: healthy\n");
  return null;
});

// APIStop stops the API server process.
patchClass(() => CLI, "apiStop", async function (this: CLI, _cfg: Config): Promise<Error | null> {
  // Try to find and kill the API process
  // First, check if there's a PID file
  const pidFile = apiPIDFile();
  let pidData: string | null = null;
  try {
    pidData = await readFile(pidFile, "utf8");
  } catch {
    // no PID file
  }
  if (pidData !== null) {
    const pidStr = pidData.trim();
    const pid = atoi(pidStr);
    if (pid !== null) {
      // os.FindProcess on Unix always succeeds; process.Kill sends SIGKILL.
      try {
        process.kill(pid, "SIGKILL");
      } catch (err) {
        return new Error(`failed to kill API server process ${pid}: ${errorMessage(err)}`, { cause: err });
      }
      // Remove PID file after killing
      await rm(pidFile, { force: true }); // os.Remove, error ignored
      fprintf(this.out, "API server (PID %d) stopped successfully\n", pid);
      return null;
    }
  }

  // If no PID file, try to find the process manually
  fprintf(this.out, "No PID file found at %s\n", pidFile);
  fprintf(this.out, "To stop the API server manually:\n");
  fprintf(this.out, "1. Find the API server process: ps aux | grep 'nine api serve'\n");
  fprintf(this.out, "2. Kill it: kill <PID>\n");
  return null;
});

// checkAPIHealth checks if the API server is running and healthy.
export async function checkAPIHealth(cfg: Config): Promise<Error | null> {
  // Try to connect to the health endpoint
  const url = `http://${getHost(cfg.api)}:${getPort(cfg.api)}/api/v1/health`;

  let resp: Response;
  try {
    resp = await fetch(url, { signal: AbortSignal.timeout(2000) }); // http.Client{Timeout: 2s}
  } catch (err) {
    return new Error(`could not connect to API: ${errorMessage(err)}`, { cause: err });
  }

  if (resp.status !== 200) {
    await resp.body?.cancel().catch(() => {});
    return new Error(`API returned status: ${resp.status}`);
  }

  let health: { status?: string };
  try {
    health = (await resp.json()) as { status?: string };
  } catch (err) {
    return new Error(`could not parse health response: ${errorMessage(err)}`, { cause: err });
  }

  if (health.status !== "healthy" && health.status !== "degraded") {
    return new Error(`API status is: ${health.status}`);
  }

  return null;
}

// APIProcessInfo holds information about a running API process.
export interface APIProcessInfo {
  pid: number;
  startedAt: Date;
  port: number;
  host: string;
}

// FindAPIProcess finds any running API server processes.
export function findAPIProcess(_cfg: Config): [APIProcessInfo | null, Error | null] {
  // This is a placeholder for a more sophisticated implementation
  // that would find and manage API processes
  return [null, new Error("API process management not yet implemented")];
}

// StartAPIProcess starts the API server as a background process.
export function startAPIProcess(cfg: Config): [ChildProcess | null, Error | null] {
  const args = ["api", "serve"];

  // Add flags from config
  if (getPort(cfg.api) !== DefaultAPIPort) {
    args.push("--port", String(getPort(cfg.api)));
  }
  if (getHost(cfg.api) !== DefaultAPIHost) {
    args.push("--host", getHost(cfg.api));
  }
  if (cfg.api.auth_token !== "") {
    args.push("--auth-token", cfg.api.auth_token);
  }

  let cmd: ChildProcess;
  try {
    cmd = spawnMaybeJs(nineBin(), args, {
      detached: true, // SysProcAttr.Setsid
      stdio: "ignore",
    });
  } catch (err) {
    return [null, new Error(`failed to start API: ${errorMessage(err)}`, { cause: err })];
  }
  cmd.unref(); // Go never Waits; let the parent exit independently
  return [cmd, null];
}

// StopAPIProcess stops a running API process.
export function stopAPIProcess(pid: number): Error | null {
  // os.FindProcess (always succeeds on Unix) + process.Kill (SIGKILL).
  try {
    process.kill(pid, "SIGKILL");
    return null;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

// APIClient provides methods for interacting with the API server.
export class APIClient {
  baseURL: string;
  authToken: string;
  // Go carries *http.Client with a Timeout; fetch has no client object, so the
  // timeout lives here and doRequest applies it via AbortSignal.timeout.
  timeoutMs: number;

  constructor(baseURL: string, authToken: string, timeoutMs: number) {
    this.baseURL = baseURL;
    this.authToken = authToken;
    this.timeoutMs = timeoutMs;
  }

  // doRequest makes an HTTP request to the API.
  async doRequest(method: string, path: string, body: unknown): Promise<[Uint8Array | null, Error | null]> {
    const url = this.baseURL + path;

    let bodyText: string | undefined;
    if (body !== null && body !== undefined) {
      bodyText = JSON.stringify(body);
    }

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.authToken !== "") {
      headers["Authorization"] = "Bearer " + this.authToken;
    }

    let resp: Response;
    try {
      resp = await fetch(url, { method, headers, body: bodyText, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      return [null, err instanceof Error ? err : new Error(String(err))];
    }

    if (resp.status >= 400) {
      const text = await resp.text();
      try {
        const errResp = JSON.parse(text) as APIErrorResponse;
        return [null, new Error(`${errResp.error.code}: ${errResp.error.message}`)];
      } catch {
        return [null, new Error(`API error: ${resp.status}`)];
      }
    }

    return [new Uint8Array(await resp.arrayBuffer()), null];
  }

  // Status returns the API server status.
  async status(): Promise<[APIStatusResponse | null, Error | null]> {
    const [data, err] = await this.doRequest("GET", "/status", null);
    if (err) return [null, err];
    try {
      return [JSON.parse(Buffer.from(data!).toString("utf8")) as APIStatusResponse, null];
    } catch (e) {
      return [null, e instanceof Error ? e : new Error(String(e))];
    }
  }

  // Health returns the API server health.
  async health(): Promise<[APIHealthResponse | null, Error | null]> {
    const [data, err] = await this.doRequest("GET", "/health", null);
    if (err) return [null, err];
    try {
      return [JSON.parse(Buffer.from(data!).toString("utf8")) as APIHealthResponse, null];
    } catch (e) {
      return [null, e instanceof Error ? e : new Error(String(e))];
    }
  }
}

// NewAPIClient creates a new API client.
export function newAPIClient(cfg: Config): APIClient {
  return new APIClient(
    `http://${getHost(cfg.api)}:${getPort(cfg.api)}/api/v1`,
    cfg.api.auth_token,
    getTimeoutSeconds(cfg.api) * 1000, // time.Duration(cfg.API.GetTimeoutSeconds()) * time.Second
  );
}
