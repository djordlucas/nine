// Port of internal/plugin/mcpserver.go.
//
// StartMCPServer connects to one external MCP server and registers it as a
// plugin named `mcp:<server>` with its tools prefixed `<server>__`
// (R-PLUG.15). A `command` spec is spawned as a supervised child of the daemon
// — no bridge process in between — and spoken to over stdio; a `url` spec is
// reached over streamable HTTP. The spawned server gets the same sanitized
// environment, cache dir, and disable switch as any plugin (R-PLUG.13/14/11);
// the config itself comes from the spec, never from nine.toml in the child.

import { rm } from "node:fs/promises";

import { log } from "../util/logger.js";
import {
  ToolSeparator,
  formatDurationMs,
  handshakeTimeoutMs,
  ctxErrText,
  protocolVersionFor,
  type ServerSpec,
} from "../mcp/mcp.js";
import { handshake, withSpillDir, type Conn, type Tool } from "../mcp/client.js";
import { dialHTTP } from "../mcp/http.js";
import { dialStdioEnv } from "../mcp/stdio.js";
import { allocCacheDir, persistentEnv } from "./cache.js";
import { sanitizedHostEnv } from "./env.js";
import { disabledErr, mcpInstanceName, Plugin, type Manager } from "./manager.js";
import { newMCPClient } from "./mcpclient.js";
import type { ToolDefinition } from "./contract.js";

// startMCPServer is Manager.StartMCPServer (see manager.ts for the method).
export async function startMCPServer(m: Manager, spec: ServerSpec): Promise<Plugin> {
  const name = mcpInstanceName(spec.name);

  // Every start path funnels through here, so a disabled server cannot be
  // connected by any caller.
  if (await m.isDisabled(name)) {
    throw disabledErr(name);
  }

  // A spawned server gets a cache dir like any plugin child (it may spill
  // binary parts there, R-PLUG.15b); a hosted one gets one too, because the
  // client now runs inside the daemon and needs somewhere Nine-owned to put
  // spilled bytes.
  const [cacheDir, ephemeral] = await allocCacheDir(m, name);
  const reclaim = async (): Promise<void> => {
    if (ephemeral && cacheDir !== "") {
      await rm(cacheDir, { recursive: true, force: true }).catch(() => {}); // start failed; reclaim the dir we just made
    }
  };

  // The handshake runs under the handshake budget, not the socket budget:
  // there is no socket to wait for any more, and an `npx`-launched server
  // routinely needs far longer than any socket timeout just to start.
  const signal = AbortSignal.timeout(handshakeTimeoutMs());

  let conn: Conn;
  if (spec.url !== undefined && spec.url !== "") {
    conn = dialHTTP(spec.url, spec.headers, [withSpillDir(cacheDir)]);
  } else {
    const env = [...sanitizedHostEnv(), ...m.env, ...(await m.envFor(name))];
    if (cacheDir !== "") {
      env.push("NINE_PLUGIN_CACHE_DIR=" + cacheDir, "NINE_PLUGIN_CACHE_PERSISTENT=" + persistentEnv(!ephemeral));
    }
    for (const [k, v] of Object.entries(spec.env ?? {})) {
      env.push(k + "=" + v);
    }
    try {
      conn = await dialStdioEnv(spec.command ?? "", spec.args ?? [], env, [withSpillDir(cacheDir)]);
    } catch (err) {
      await reclaim();
      throw err;
    }
  }

  let version = spec.nine_version;
  if (version === undefined || version === "") {
    version = "unknown";
  }
  let tools: Tool[];
  try {
    tools = await handshake(signal, conn, protocolVersionFor(spec), "nine", version);
  } catch (err) {
    await conn.stop().catch(() => {}); // best-effort teardown on a failed handshake
    await reclaim();
    if (signal.aborted) {
      throw new Error(`handshake timed out after ${formatDurationMs(handshakeTimeoutMs())}: ${ctxErrText(signal)}`);
    }
    throw err;
  }

  // Prefixing lives here now, in the one client: two servers that both
  // advertise `search` would otherwise collide and one would silently lose
  // its tool (R-PLUG.9). First-party tools keep bare names (R-PLUG.16).
  const defs: ToolDefinition[] = [];
  for (const t of tools) {
    defs.push({
      name: spec.name + ToolSeparator + t.name,
      description: t.description,
      input_schema: t.inputSchema,
    });
  }

  // stdio is serial (R-PLUG.8): one client-side write lock, declared as
  // max_concurrent 1. HTTP transports are concurrent.
  let maxConcurrent = 0;
  if (spec.url === undefined || spec.url === "") {
    maxConcurrent = 1;
  }

  const p = new Plugin(
    name,
    newMCPClient(name, "", null, null, conn),
    defs,
    maxConcurrent,
    cacheDir,
    ephemeral,
  );

  // A spawned server that dies on its own marks the plugin down: the row stays
  // in the roster, and the next call errors on the dead connection, instead of
  // a bridge process serving a plugin with nothing behind it.
  if (spec.url === undefined || spec.url === "") {
    void (async () => {
      await conn.exited();
      if (await conn.stoppedDeliberately()) {
        return;
      }
      log.warn("MCP server exited; its tools will fail until the daemon restarts", "server", spec.name);
    })();
  }

  await m.track(p);
  log.info("MCP server started", "name", name, "tools", defs.length,
    "transport", transportName(spec), "max_concurrent", maxConcurrent);
  return p;
}

// tryStartMCPServer is startMCPServer with tryStart's tolerance: it logs and
// returns null rather than failing the daemon's boot, so one unreachable MCP
// server does not stop Nine from starting.
export async function tryStartMCPServer(m: Manager, spec: ServerSpec): Promise<Plugin | null> {
  const name = mcpInstanceName(spec.name);
  if (await m.isDisabled(name)) {
    await m.noteDisabledSkip(name);
    log.info("MCP server disabled by config, not starting", "name", name);
    return null;
  }
  try {
    return await startMCPServer(m, spec);
  } catch (err) {
    log.warn("MCP server start failed", "name", name, "err", err);
    return null;
  }
}

// transportName names the spec's transport for logs.
function transportName(spec: ServerSpec): string {
  if (spec.url !== undefined && spec.url !== "") {
    return "streamable-http";
  }
  if (spec.socket !== undefined && spec.socket !== "") {
    return "unix-socket-http";
  }
  return "stdio";
}
