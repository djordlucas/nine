/**
 * Port of internal/plugin/manager.go.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { spawnMaybeJs, nineBin } from "../util/ids.js";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { log } from "../util/logger.js";
import { Mutex } from "../util/mutex.js";
import { handshakeTimeoutMs, formatDurationMs, ctxErrText, ProtocolVersionStdio } from "../mcp/mcp.js";
import { connectSocket, handshake, withSpillDir, type Conn, type Tool } from "../mcp/client.js";
import { dialStdioEnv } from "../mcp/stdio.js";
import { allocSocketPath as procAllocSocketPath } from "../proc/proc.js";
import {
  sprintf,
  withTimeout,
  type CallRequest,
  type CallResult,
  type DescribeResult,
  type ToolDefinition,
} from "./contract.js";
import type { JobStatus } from "./jobstate.js";
import { allocCacheDir, persistentEnv, sweepCache as sweepCacheImpl } from "./cache.js";
import { sanitizedHostEnv } from "./env.js";
import { MCPClient, newMCPClient } from "./mcpclient.js";
import { ProcWatch, watchProcess, waitForSocket } from "./process.js";
import {
  loadUserPlugins as loadUserPluginsImpl,
  reloadUserPlugins as reloadUserPluginsImpl,
  installUserPlugin as installUserPluginImpl,
} from "./userplugins.js";
import { startMCPServer as startMCPServerImpl, tryStartMCPServer as tryStartMCPServerImpl } from "./mcpserver.js";
import { startWasm as startWasmImpl } from "./wasm_plugin.js";
import type { ServerSpec } from "../mcp/mcp.js";

// Plugin transports (the manifest's `transport` key, R-PLUG.1): the default is
// streamable HTTP on the per-plugin Unix socket (concurrent); stdio is the
// opt-in (serial). adr/modular_nine.md §9.6.
export const TransportHTTP = "http";
export const TransportStdio = "stdio";

// socketDir is a short fixed directory for plugin sockets. It must be short to
// stay under the macOS sun_path limit (104 chars); $TMPDIR on darwin overflows
// it. It is a directory and does not collide with the daemon's own socket file.
// Internal, but exported for the package's other files (Go: same package).
export const socketDir = "/tmp/nine";

// socketReadyTimeoutMs bounds how long Start waits for a plugin that is alive but
// has not yet listened. A plugin that *dies* during startup no longer waits this
// out — waitForSocket notices the exit and fails immediately with the cause — so
// this governs only the slow-but-healthy case. (Go: 30 * time.Second; the long
// comment about the measured tail lives in the Go source.)
//
// Measured on an idle machine: ~13ms for a warm binary, ~205ms for a freshly-built
// one, the difference being the first-execution cost the OS charges for a binary
// it has not seen before (code-signing assessment on darwin). The test suite pays
// that cost every run, since it rebuilds its fixture plugin, and does so while
// every other package is building and running in parallel.
//
// 3s was ~15x the observed worst case and still produced a recurring flake
// (TestRegisterPlugin), which says the tail is much longer than the median under
// load. Raising it is close to free: this is a poll that returns the moment the
// dial succeeds, not a sleep, so a healthy plugin is unaffected and only a
// genuinely stuck one waits longer before being declared dead.
export const socketReadyTimeoutMs = 30_000;

// Plugin is a running plugin process with its advertised tools.
export class Plugin {
  name: string;
  // client is the MCP client to the plugin process: streamable HTTP on the
  // plugin's Unix socket, or stdio for a stdio-transport plugin. MCP is the
  // only wire protocol across a process boundary (adr/modular_nine.md).
  client: MCPClient;
  tools: ToolDefinition[];
  // user marks a plugin loaded from the operator's plugins directory rather
  // than a built-in. Reload stops and re-discovers only user plugins.
  user = false;

  // asyncJobs mirrors the plugin's describe flag: it can run detached work and
  // answer job_status / job_cancel. The daemon refuses a job_id from a plugin
  // with this false — fail-closed against version skew.
  asyncJobs = false;

  // maxConcurrent mirrors what the plugin declared (R-PLUG.8): 0 is unbounded,
  // a finite value means its handlers are not safe to run in parallel. The
  // transport is already bounded by it; keeping it here makes the declaration
  // observable rather than only enforced, which is what lets a caller or a test
  // check what a plugin actually promised.
  maxConcurrent: number;

  // cacheDir is the plugin's scratch directory (docs/plugin-capabilities.md §4),
  // handed over as NINE_PLUGIN_CACHE_DIR. Empty when no cache root is configured.
  // cacheEphemeral marks it for removal on stop; a persistent dir is left alone.
  cacheDir: string;
  cacheEphemeral: boolean;

  constructor(
    name: string,
    client: MCPClient,
    tools: ToolDefinition[],
    maxConcurrent: number,
    cacheDir: string,
    cacheEphemeral: boolean,
  ) {
    this.name = name;
    this.client = client;
    this.tools = tools;
    this.maxConcurrent = maxConcurrent;
    this.cacheDir = cacheDir;
    this.cacheEphemeral = cacheEphemeral;
  }
}

// UserPluginStatus records the outcome of trying to load one operator plugin
// from the scan directory, for `nine plugins` reporting. Loaded plugins carry
// their advertised tool names; a skipped one carries the reason in error.
// Wire field names are the Go json tags verbatim.
export interface UserPluginStatus {
  name: string;
  manifest: string;
  loaded: boolean;
  tools?: string[];
  error?: string;
}

// Manager spawns and manages plugin processes.
export class Manager {
  mu = new Mutex();
  // Go field `running`; renamed because the accessor method is running() in TS.
  runningPlugins: Plugin[] = [];

  env: string[];
  pluginBin: string;

  // disabled names plugins the operator has switched off ([plugins].disabled,
  // R-PLUG.14). disabledSkipped records the default plugins actually refused at
  // boot, so `nine plugins` can show them as off rather than silently missing.
  // User plugins are not recorded here — loadUserPlugins already keeps its own
  // per-plugin status with the reason.
  disabled: Record<string, boolean> = {};
  // Go field `disabledSkipped`; renamed because the accessor is disabledSkipped() in TS.
  disabledSkippedList: string[] = [];

  // builtinBin overrides the executable re-exec'd for built-in plugins
  // (startMCPBuiltin). Empty means os.Executable(), which is correct in the
  // daemon and wrong under tests, where the running binary is the test
  // binary; tests set this to a built nine. See setBuiltinBinary.
  builtinBin = "";

  // pluginEnv resolves a plugin's extra spawn environment (built-in defaults +
  // operator settings) by name. Set by the daemon via setPluginEnv so this
  // package stays config-agnostic (docs/plugin-capabilities.md §3). Undefined
  // means no extra env — the pre-settings behaviour, used by tests and probes.
  pluginEnv?: (name: string) => string[];

  // cacheRoot is the directory under which per-plugin cache dirs are created
  // (docs/plugin-capabilities.md §4); persistCache reports whether a given
  // plugin's dir survives restarts. Both set by the daemon via setCacheConfig;
  // an empty cacheRoot disables cache dirs entirely (tests, probes).
  cacheRoot = "";
  persistCache?: (name: string) => boolean;

  userDir = "";
  // The Go field is `userStatus`; renamed here because the public accessor
  // method is userStatus() in TS.
  userStatusRows: UserPluginStatus[] = [];

  constructor(nineBin: string) {
    this.pluginBin = nineBin;
    this.env = ["NINE_BIN=" + nineBin];
  }

  // setPluginEnv installs the resolver used to look up a plugin's extra spawn
  // environment by name (typically config.Config.PluginEnvs). It is optional: with
  // no resolver installed, plugins start with only the manager's own env, which is
  // the behaviour tests and Probe callers rely on.
  async setPluginEnv(fn: (name: string) => string[]): Promise<void> {
    await this.mu.withLock(() => {
      this.pluginEnv = fn;
    });
  }

  // setDisabled installs the set of plugin names that must never start
  // (typically config.Plugins.Disabled). Names are wire names — `shell`,
  // `browser`, a user plugin's manifest name — and apply to every start path.
  async setDisabled(names: string[]): Promise<void> {
    await this.mu.withLock(() => {
      this.disabled = {};
      for (const n of names) {
        this.disabled[n] = true;
      }
    });
  }

  // isDisabled reports whether name is switched off by config.
  async isDisabled(name: string): Promise<boolean> {
    return this.mu.withLock(() => this.disabled[name] === true);
  }

  // disabledSkipped returns the default plugins that were refused at boot because
  // they are disabled, for the `nine plugins` roster.
  async disabledSkipped(): Promise<string[]> {
    return this.mu.withLock(() => [...this.disabledSkippedList]);
  }

  // unmatchedDisabled returns the names in the disabled set that never actually
  // refused anything, once loading is done. Every such name is a mistake with a
  // silent and dangerous failure mode: `disabled = ["shel"]` withholds nothing and
  // leaves `shell` — arbitrary command execution — running, with no error, no
  // roster entry, and an operator who believes otherwise. Names cannot be
  // validated when config is read, because a user plugin's name is not known
  // until its directory is scanned, so this is checked after boot instead.
  async unmatchedDisabled(): Promise<string[]> {
    return this.mu.withLock(() => {
      const matched: Record<string, boolean> = {};
      for (const n of this.disabledSkippedList) {
        matched[n] = true;
      }
      const out: string[] = [];
      for (const name of Object.keys(this.disabled)) {
        if (!matched[name]) {
          out.push(name);
        }
      }
      out.sort();
      return out;
    });
  }

  // noteDisabledSkip records a refused default plugin once, for the roster.
  async noteDisabledSkip(name: string): Promise<void> {
    await this.mu.withLock(() => {
      for (const n of this.disabledSkippedList) {
        if (n === name) {
          return;
        }
      }
      this.disabledSkippedList.push(name);
    });
  }

  // setBuiltinBinary overrides the nine executable used to spawn built-in plugins.
  // The daemon never needs it — os.Executable() is the nine binary there. Tests do:
  // their os.Executable() is the test binary, which has no `plugin serve`
  // subcommand, so they build a nine and point the manager at it.
  async setBuiltinBinary(binPath: string): Promise<void> {
    await this.mu.withLock(() => {
      this.builtinBin = binPath;
    });
  }

  // setCacheConfig installs the cache-dir root and the per-plugin persistence
  // resolver (typically config.Config.PluginCacheRoot and PluginPersistCache).
  // With an empty root, plugins start without a cache dir — the behaviour tests
  // and probes rely on.
  async setCacheConfig(root: string, persist: (name: string) => boolean): Promise<void> {
    await this.mu.withLock(() => {
      this.cacheRoot = root;
      this.persistCache = persist;
    });
  }

  // sweepCache removes leftover ephemeral cache dirs under the cache root.
  // See cache.ts.
  async sweepCache(): Promise<void> {
    await sweepCacheImpl(this);
  }

  // envFor returns the extra environment for the named plugin via the installed
  // resolver, or an empty slice when none is set (Go: nil).
  async envFor(name: string): Promise<string[]> {
    const fn = await this.mu.withLock(() => this.pluginEnv);
    if (fn === undefined) {
      return [];
    }
    return fn(name);
  }

  // getPluginBinaryPath returns the full path to the named plugin binary.
  getPluginBinaryPath(name: string): string {
    if (this.pluginBin !== "") {
      return path.join(this.pluginBin, name);
    }
    return path.join("/data/bin", name);
  }

  // start spawns a native plugin binary that speaks MCP streamable HTTP on a
  // per-plugin Unix socket — the default plugin transport (R-PLUG.16) — and
  // returns the running Plugin. The plugin listens on the socket named by
  // NINE_PLUGIN_SOCKET; the manager handshakes MCP on it (initialize → tools/list).
  async start(binaryPath: string, ...extraEnv: string[]): Promise<Plugin> {
    return this.startSocket(binaryLaunch(binaryPath), extraEnv);
  }

  // startStdio spawns a native plugin binary that speaks MCP over its stdio pipes
  // (the stdio opt-in, adr/modular_nine.md §9.6). No socket is allocated; the
  // transport is serial, so the plugin is registered with max_concurrent 1.
  async startStdio(binaryPath: string, ...extraEnv: string[]): Promise<Plugin> {
    return this.startStdioLaunch(binaryLaunch(binaryPath), extraEnv);
  }

  // startMCPBuiltin spawns a built-in plugin — one whose handlers are linked into the
  // nine binary (internal/builtins) — by re-executing that binary as
  // `nine mcp serve <name>` (adr/modular_nine.md). Everything past the spawn is
  // identical to start: a separate process, its own socket, the sanitized
  // environment, a cache dir, and the MCP handshake in spawnAndHandshake. Only the
  // subcommand differs.
  async startMCPBuiltin(name: string, ...extraEnv: string[]): Promise<Plugin> {
    const bin = await this.builtinBinary();
    return this.startSocket(mcpBuiltinLaunch(bin, name), extraEnv);
  }

  // tryStartMCPBuiltin is tryStart for an MCP-serving built-in: it logs and
  // returns null rather than failing the daemon's boot.
  async tryStartMCPBuiltin(name: string, ...extraEnv: string[]): Promise<Plugin | null> {
    if (await this.isDisabled(name)) {
      await this.noteDisabledSkip(name);
      log.info("MCP built-in plugin disabled by config, not starting", "name", name);
      return null;
    }
    try {
      return await this.startMCPBuiltin(name, ...extraEnv);
    } catch (err) {
      log.warn("MCP built-in plugin start failed", "name", name, "err", err);
      return null;
    }
  }

  // startSocket is the unix-socket-HTTP start path: spawn, wait for the socket,
  // MCP-handshake on it, track. Every socket start path (start, startMCPBuiltin)
  // funnels through here, so a disabled plugin cannot be spawned by any caller —
  // no process, no socket, no cache dir (R-PLUG.14). External MCP servers are
  // covered too: startMCPServer checks the same set by instance name (R-PLUG.15).
  private async startSocket(l: Launch, extraEnv: string[]): Promise<Plugin> {
    const name = l.name;

    if (await this.isDisabled(name)) {
      throw disabledErr(name);
    }

    const env = [...this.env, ...extraEnv];

    // Allocate the plugin's cache dir and hand it over as Nine-owned env vars.
    // They go last so Nine's values win over anything inherited; an operator
    // cannot set them via [plugin.<name>.settings] (they are reserved).
    const [cacheDir, ephemeral] = await allocCacheDir(this, name);
    if (cacheDir !== "") {
      env.push("NINE_PLUGIN_CACHE_DIR=" + cacheDir, "NINE_PLUGIN_CACHE_PERSISTENT=" + persistentEnv(!ephemeral));
    }

    let spawned: Spawned;
    try {
      spawned = await spawnAndHandshake(l, env);
    } catch (err) {
      if (ephemeral && cacheDir !== "") {
        await rm(cacheDir, { recursive: true, force: true }).catch(() => {}); // spawn failed; reclaim the dir we just made
      }
      throw err;
    }

    const p = new Plugin(
      name,
      newMCPClient(name, spawned.socketPath, spawned.cmd, spawned.watch, spawned.conn),
      spawned.desc.tools,
      spawned.desc.max_concurrent ?? 0,
      cacheDir,
      ephemeral,
    );
    await this.track(p);
    log.info("plugin started", "name", name, "transport", "unix-socket-http", "tools", spawned.desc.tools.length, "max_concurrent", spawned.desc.max_concurrent ?? 0);
    return p;
  }

  // startStdioLaunch is the stdio start path: spawn with pipes, MCP-handshake over
  // stdin/stdout, track. No socket is allocated; the transport is serial, so the
  // plugin is registered with max_concurrent 1 (R-PLUG.8). A plugin that dies
  // before answering the handshake fails the start at once ("MCP server closed
  // stdout"), which is the stdio form of the dead-before-listening check.
  private async startStdioLaunch(l: Launch, extraEnv: string[]): Promise<Plugin> {
    const name = l.name;

    if (await this.isDisabled(name)) {
      throw disabledErr(name);
    }

    const env = [...sanitizedHostEnv(), ...this.env, ...extraEnv];

    const [cacheDir, ephemeral] = await allocCacheDir(this, name);
    if (cacheDir !== "") {
      env.push("NINE_PLUGIN_CACHE_DIR=" + cacheDir, "NINE_PLUGIN_CACHE_PERSISTENT=" + persistentEnv(!ephemeral));
    }

    const signal = AbortSignal.timeout(handshakeTimeoutMs());

    let conn: Conn;
    try {
      conn = await dialStdioEnv(l.path, l.args, env, [withSpillDir(cacheDir)]);
    } catch (err) {
      if (ephemeral && cacheDir !== "") {
        await rm(cacheDir, { recursive: true, force: true }).catch(() => {});
      }
      throw new Error(`start plugin: ${(err as Error).message}`);
    }
    let tools: Tool[];
    try {
      tools = await handshake(signal, conn, ProtocolVersionStdio, "nine", "unknown");
    } catch (err) {
      await conn.stop().catch(() => {}); // best-effort teardown on a failed handshake
      if (ephemeral && cacheDir !== "") {
        await rm(cacheDir, { recursive: true, force: true }).catch(() => {});
      }
      if (signal.aborted) {
        throw new Error(`handshake timed out after ${formatDurationMs(handshakeTimeoutMs())}: ${ctxErrText(signal)}`);
      }
      throw err;
    }

    const p = new Plugin(name, newMCPClient(name, "", null, null, conn), mcpToolsToDefs(tools), 1, cacheDir, ephemeral);
    void (async () => {
      await conn.exited();
      if (await conn.stoppedDeliberately()) {
        return;
      }
      log.warn("plugin process exited; its tools will fail until the daemon restarts", "name", name);
    })();
    await this.track(p);
    log.info("plugin started", "name", name, "transport", "stdio", "tools", p.tools.length, "max_concurrent", 1);
    return p;
  }

  // builtinBinary resolves the nine executable to re-exec for built-in plugins.
  // It is the running binary unless a test has overridden it via
  // setBuiltinBinary — under tests the running binary is the test binary,
  // which knows nothing about serving plugins.
  async builtinBinary(): Promise<string> {
    const override = await this.mu.withLock(() => this.builtinBin);
    if (override !== "") {
      return override;
    }
    // os.Executable(); process.execPath cannot fail the way Go's can.
    return nineBin();
  }

  async track(p: Plugin): Promise<void> {
    await this.mu.withLock(() => {
      this.runningPlugins.push(p);
    });
  }

  async untrack(p: Plugin): Promise<void> {
    await this.mu.withLock(() => {
      const i = this.runningPlugins.indexOf(p);
      if (i >= 0) {
        this.runningPlugins.splice(i, 1);
      }
    });
  }

  // running returns a snapshot of all currently running plugins.
  async running(): Promise<Plugin[]> {
    return this.mu.withLock(() => [...this.runningPlugins]);
  }

  // stopAll stops all tracked plugins, accumulating errors (errors.Join).
  async stopAll(): Promise<Error | null> {
    const errs: Error[] = [];
    for (const p of await this.running()) {
      const err = await this.stop(p);
      if (err !== null) {
        errs.push(err);
      }
    }
    if (errs.length === 0) {
      return null; // errors.Join of nothing is nil
    }
    // errors.Join renders the messages joined with "\n".
    return new Error(errs.map((e) => e.message).join("\n"));
  }

  // tryStart starts a plugin shipped as its own binary under [plugins].bin,
  // logging and returning null rather than failing the daemon's boot. Built-in
  // plugins use tryStartMCPBuiltin instead — they have no binary to look up.
  async tryStart(name: string, ...extraEnv: string[]): Promise<Plugin | null> {
    // Checked before the binary lookup so a disabled plugin reports as disabled
    // rather than as a missing binary — two very different things for an
    // operator reading the log.
    if (await this.isDisabled(name)) {
      await this.noteDisabledSkip(name);
      log.info("plugin disabled by config, not starting", "name", name);
      return null;
    }
    const bin = this.getPluginBinaryPath(name);
    if (!(await fileExists(bin))) {
      log.warn("binary to start does not exist", "name", name, "path", bin);
      return null;
    }
    try {
      return await this.start(bin, ...extraEnv);
    } catch (err) {
      log.warn("plugin start failed", "name", name, "err", err);
      return null;
    }
  }

  // call invokes a tool on a running plugin and returns the result. The signal is
  // carried to the plugin (HTTP request for native plugins) for cancellation and
  // deadlines, e.g. task_timeout.
  async call(signal: AbortSignal | undefined, p: Plugin, toolName: string, args: unknown): Promise<CallResult> {
    const result = await p.client.call(signal, "plugin.call", { tool: toolName, args } as CallRequest);
    // Go: json.Unmarshal(result, &cr) — a JSON round trip keeps the error path
    // ("unmarshal call result: ...") when the value is not decodable.
    let cr: CallResult;
    try {
      cr = JSON.parse(JSON.stringify(result)) as CallResult;
    } catch (err) {
      throw new Error(`unmarshal call result: ${(err as Error).message}`);
    }
    return cr;
  }

  // healthCheck proves a running plugin still answers on its live connection — a
  // tools/list round trip bounded by the handshake timeout — before its tools are
  // (further) exposed to sessions (adr/agents-concept.md A7): a plugin that
  // listened at spawn but died since is caught here, not on the first tool call.
  async healthCheck(signal: AbortSignal | undefined, p: Plugin | null): Promise<void> {
    if (p === null || p === undefined || p.client == null || p.client.conn == null) {
      throw new Error("plugin is not running");
    }
    const s = withTimeout(signal, handshakeTimeoutMs());
    try {
      await p.client.conn.call(s, "tools/list", {});
    } catch (err) {
      throw new Error(sprintf("health check on %q: %w", p.name, err));
    }
  }

  // jobStatus asks a plugin for the status of one of its jobs
  // (docs/plugin-capabilities.md §5). An unknown job id is not an RPC error: the
  // plugin answers a failed status, so a daemon that lost track cannot wedge.
  async jobStatus(signal: AbortSignal | undefined, p: Plugin, pluginJobID: string): Promise<JobStatus> {
    const raw = await p.client.call(signal, "plugin.job_status", { job_id: pluginJobID });
    let st: JobStatus;
    try {
      st = JSON.parse(JSON.stringify(raw)) as JobStatus;
    } catch (err) {
      throw new Error(`unmarshal job status: ${(err as Error).message}`);
    }
    return st;
  }

  // jobCancel best-effort cancels one of a plugin's jobs.
  async jobCancel(signal: AbortSignal | undefined, p: Plugin, pluginJobID: string): Promise<void> {
    await p.client.call(signal, "plugin.job_cancel", { job_id: pluginJobID });
  }

  // pluginByName returns the running plugin with the given name, or null.
  async pluginByName(name: string): Promise<Plugin | null> {
    for (const p of await this.running()) {
      if (p.name === name) {
        return p;
      }
    }
    return null;
  }

  // stop gracefully shuts down the plugin process.
  async stop(p: Plugin): Promise<Error | null> {
    const err = await p.client.stop();
    if (err === null) {
      log.debug("plugin stopped");
    }
    // The process is down (client.stop waited on it), so its scratch dir is now
    // safe to reclaim. Persistent dirs are the operator's to keep.
    if (p.cacheEphemeral && p.cacheDir !== "") {
      await rm(p.cacheDir, { recursive: true, force: true }).catch(() => {}); // best-effort scratch cleanup
    }
    await this.untrack(p);
    return err;
  }

  // listRunning returns the names of all currently running plugins.
  async listRunning(): Promise<string[]> {
    const plugins = await this.running();
    return plugins.map((p) => p.name);
  }

  // --- methods ported from sibling files, delegated so each Go file keeps its TS file ---

  // loadUserPlugins discovers and starts operator plugins from dir and remembers
  // dir for later reloadUserPlugins calls. See userplugins.ts.
  async loadUserPlugins(dir: string): Promise<void> {
    await loadUserPluginsImpl(this, dir);
  }

  // reloadUserPlugins re-runs discovery against the directory last passed to
  // loadUserPlugins. See userplugins.ts.
  async reloadUserPlugins(): Promise<void> {
    await reloadUserPluginsImpl(this);
  }

  // installUserPlugin stages, vets and lands a user plugin's files into the user
  // dir. See userplugins.ts.
  async installUserPlugin(files: Record<string, Uint8Array>): Promise<string> {
    return installUserPluginImpl(this, files);
  }

  // userStatus returns a snapshot of the outcome of the last user-plugin load,
  // for `nine plugins` reporting.
  async userStatus(): Promise<UserPluginStatus[]> {
    return this.mu.withLock(() => [...this.userStatusRows]);
  }

  // startMCPServer connects to one external MCP server and registers it as a
  // plugin named `mcp:<server>`. See mcpserver.ts.
  async startMCPServer(spec: ServerSpec): Promise<Plugin> {
    return startMCPServerImpl(this, spec);
  }

  async tryStartMCPServer(spec: ServerSpec): Promise<Plugin | null> {
    return tryStartMCPServerImpl(this, spec);
  }

  // startWasm starts a Wasm plugin module hosted by the wasm-runner. See wasm_plugin.ts.
  async startWasm(name: string, modulePath: string, format: string, ...extraEnv: string[]): Promise<Plugin> {
    return startWasmImpl(this, name, modulePath, format, ...extraEnv);
  }
}

// newManager creates a Manager that passes nineBin to each plugin via the
// NINE_BIN environment variable (appended to the inherited OS environment).
export function newManager(nineBin: string): Manager {
  return new Manager(nineBin);
}

// ErrPluginDisabled is returned by the start path for a plugin the operator has
// switched off. Callers that treat a missing plugin as tolerable (tryStart,
// tryStartMCPBuiltin, loadUserPlugins) report it as a deliberate choice rather than
// a failure.
export const ErrPluginDisabled = new Error("plugin disabled in [plugins].disabled");

// disabledErr is fmt.Errorf("%q: %w", name, ErrPluginDisabled) with the cause
// preserved so `err.cause === ErrPluginDisabled` replaces errors.Is.
export function disabledErr(name: string): Error {
  const err = new Error(sprintf("%q: %w", name, ErrPluginDisabled));
  err.cause = ErrPluginDisabled;
  return err;
}

// launch is how to run one plugin process: the executable plus any leading
// arguments, and the wire name the resulting plugin is known by. A standalone
// plugin binary is named after its file and takes no arguments; a built-in is
// the nine binary run as `nine mcp serve <name>`, so its name cannot be
// derived from the path (that would name every built-in "nine").
export interface Launch {
  name: string;
  path: string;
  args: string[];
}

// binaryLaunch runs a standalone plugin binary — a user plugin.
export function binaryLaunch(binaryPath: string): Launch {
  return { name: path.basename(binaryPath), path: binaryPath, args: [] };
}

// mcpBuiltinLaunch runs a built-in that serves MCP out of the nine binary at
// nineBin: `nine mcp serve <name>` (adr/modular_nine.md). The wire name is the
// built-in's own, exactly as in binaryLaunch.
export function mcpBuiltinLaunch(nineBin: string, name: string): Launch {
  return { name, path: nineBin, args: ["mcp", "serve", name] };
}

// mcpInstanceName is the plugin name an MCP server runs under. One function so
// the daemon that starts it, the roster that lists it, and the operator who
// disables it all agree on the spelling — `[plugins].disabled = ["mcp:github"]`
// has to match what boot registered, and a convention duplicated across three
// call sites is a convention that drifts.
export function mcpInstanceName(server: string): string {
  return "mcp:" + server;
}

// envRecord converts a "KEY=VALUE" list to the record spawn expects. Like Go's
// exec env handling, a later entry wins on duplicate keys.
export function envRecord(list: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kv of list) {
    const i = kv.indexOf("=");
    if (i < 0) {
      out[kv] = "";
      continue;
    }
    out[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return out;
}

// spawnPluginProcess spawns a plugin child the way Go's exec.Cmd.Start does:
// env is the child's full environment, stderr is inherited, and stdin/stdout are
// the null device unless stdinPipe is set (the wasm-runner reads its module
// handshake on stdin). Node reports a spawn failure asynchronously via "error",
// so wait for "spawn" or "error" to keep the failure where the Go caller
// expects it, wrapped as "start plugin: ...".
export function spawnPluginProcess(
  binPath: string,
  args: string[],
  env: string[],
  stdinPipe = false,
): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const cmd = spawnMaybeJs(binPath, args, {
      env: envRecord(env),
      stdio: [stdinPipe ? "pipe" : "ignore", "ignore", "inherit"],
    });
    const onError = (err: Error): void => {
      cleanup();
      reject(new Error(`start plugin: ${err.message}`));
    };
    const onSpawn = (): void => {
      cleanup();
      resolve(cmd);
    };
    const cleanup = (): void => {
      cmd.off("spawn", onSpawn);
      cmd.off("error", onError);
    };
    cmd.once("spawn", onSpawn);
    cmd.once("error", onError);
    cmd.on("error", () => {}); // late errors are handled by the proc.Watch reaper
  });
}

// Spawned is the successful result of spawnAndHandshake: the caller owns cmd
// and must eventually stop it and remove socketPath, and owns conn.
export interface Spawned {
  cmd: ChildProcess;
  watch: ProcWatch;
  socketPath: string;
  desc: DescribeResult;
  conn: Conn;
}

// spawnAndHandshake spawns l on a fresh Unix socket, waits for it to
// listen, and completes the MCP handshake on it (initialize →
// notifications/initialized → tools/list). It is the shared front half of both
// start (which keeps the process running) and probeTransport (which stops it). On
// any failure it tears the process and socket down and throws; on success
// env is the full extra environment (NINE_PLUGIN_SOCKET is appended here).
export async function spawnAndHandshake(l: Launch, env: string[]): Promise<Spawned> {
  try {
    await mkdir(socketDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new Error(`create socket dir: ${(err as Error).message}`);
  }
  const socketPath = allocSocketPath(l.name);

  const fullEnv = [...env, "NINE_PLUGIN_SOCKET=" + socketPath];

  const cmd = await spawnPluginProcess(l.path, l.args, [...sanitizedHostEnv(), ...fullEnv]);

  // Claim the process's single wait up front, so startup can tell a plugin that
  // died from one that is merely slow, and so stop has a result to consume.
  const watch = watchProcess(cmd);

  const cleanup = async (): Promise<void> => {
    cmd.kill("SIGKILL"); // best-effort
    await watch.wait(); // reaped by watchProcess
    await rm(socketPath, { force: true }).catch(() => {});
  };

  try {
    await waitForSocket(socketPath, socketReadyTimeoutMs, watch);
  } catch (err) {
    await cleanup();
    throw err;
  }

  // The handshake decides nothing any more — MCP is the only wire a plugin
  // speaks (R-PLUG.1). Concurrency comes from the transport: unix-socket HTTP
  // is concurrent (0 = unbounded); stdio would be serial and is handled by
  // startStdio, which sets max_concurrent 1.
  let desc: DescribeResult;
  let conn: Conn;
  try {
    ({ desc, conn } = await handshakeSocket(socketPath));
  } catch (err) {
    await cleanup();
    throw err;
  }

  return { cmd, watch, socketPath, desc, conn };
}

// handshakeSocket completes the MCP handshake with the freshly-listening plugin
// on socketPath and returns its advertised tools with bare names — first-party
// tools are never prefixed (adr/modular_nine.md §9.9); only MCP-roster servers
// carry `<server>__` (R-PLUG.15).
export async function handshakeSocket(socketPath: string): Promise<{ desc: DescribeResult; conn: Conn }> {
  const signal = AbortSignal.timeout(handshakeTimeoutMs());
  const { conn, tools } = await connectSocket(signal, socketPath, "");
  // Unix-socket HTTP is concurrent, so max_concurrent 0 (unbounded) is the
  // honest declaration; async_jobs is false because jobs ride a _meta
  // extension the manager does not consume yet (§2).
  return { desc: { tools: mcpToolsToDefs(tools) }, conn };
}

// mcpToolsToDefs converts MCP tool listings to the plugin contract's shape. The
// input schema is carried through unchanged; only the envelope key differs.
export function mcpToolsToDefs(tools: Tool[]): ToolDefinition[] {
  const defs: ToolDefinition[] = [];
  for (const t of tools) {
    defs.push({ name: t.name, description: t.description, input_schema: t.inputSchema });
  }
  return defs;
}

// probeTransport runs binaryPath through the same handshake its start path uses
// — spawn, then the MCP handshake over the transport named (TransportHTTP: socket
// on NINE_PLUGIN_SOCKET; TransportStdio: stdio pipes) — and stops the process. It
// reports whether the binary is a valid Nine plugin (an MCP server) and, when it
// is, the tools it advertises, without tracking anything or leaving a process
// running. It backs `nine plugin validate` and the pre-load vetting of user
// plugins. env is passed straight through as extra spawn env.
export async function probeTransport(binaryPath: string, transport: string, ...env: string[]): Promise<DescribeResult> {
  // Validation must never create or touch persistent state, so Probe always
  // hands over a throwaway ephemeral cache dir removed with the process, whatever
  // the plugin's persist_cache setting (docs/plugin-capabilities.md §4).
  let cacheDir: string | null = null;
  try {
    cacheDir = await mkdtemp(path.join(os.tmpdir(), "nine-probe-cache-"));
  } catch {
    cacheDir = null; // Go: MkdirTemp error → no cache env at all
  }
  try {
    if (cacheDir !== null) {
      env = [
        ...env,
        "NINE_PLUGIN_CACHE_DIR=" + cacheDir,
        "NINE_PLUGIN_CACHE_PERSISTENT=0",
      ];
    }

    if (transport === TransportStdio) {
      const full = [...sanitizedHostEnv(), ...env];
      const signal = AbortSignal.timeout(handshakeTimeoutMs());
      const conn = await dialStdioEnv(binaryPath, [], full);
      let tools: Tool[];
      let err: unknown;
      try {
        tools = await handshake(signal, conn, ProtocolVersionStdio, "nine", "unknown");
      } catch (e) {
        err = e;
      }
      await conn.stop().catch(() => {}); // Probe is done with the process
      if (err !== undefined) {
        throw err;
      }
      return { tools: mcpToolsToDefs(tools!), max_concurrent: 1 };
    }

    const spawned = await spawnAndHandshake(binaryLaunch(binaryPath), env);
    await spawned.conn.stop().catch(() => {}); // Probe is done with the connection; the process is killed below
    spawned.cmd.kill("SIGKILL"); // best-effort
    await spawned.watch.wait(); // reaped by watchProcess
    await rm(spawned.socketPath, { force: true }).catch(() => {});
    return spawned.desc;
  } finally {
    if (cacheDir !== null) {
      await rm(cacheDir, { recursive: true, force: true }).catch(() => {}); // best-effort
    }
  }
}

// probeAny probes a bare binary without a manifest to tell its transport from:
// unix-socket HTTP first (the default), stdio as the fallback.
export async function probeAny(binaryPath: string, ...env: string[]): Promise<DescribeResult> {
  try {
    return await probeTransport(binaryPath, TransportHTTP, ...env);
  } catch {
    return probeTransport(binaryPath, TransportStdio, ...env);
  }
}

// allocSocketPath returns a unique short socket path under socketDir. Throws like
// Go's (string, error) return.
export function allocSocketPath(name: string): string {
  return procAllocSocketPath(socketDir, name);
}

// fileExists reports whether the path exists (Go: os.Stat err == nil).
// Internal, exported for the package's other files.
export async function fileExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}
