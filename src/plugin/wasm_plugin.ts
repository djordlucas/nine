// Port of internal/plugin/wasm_plugin.go.
//
// StartWasm starts a Wasm plugin module (adr/wasm-agents.md P3): the module is
// hosted by the wasm-runner child (one wasmtime instance), which listens on
// the plugin's Unix socket and bridges it to the module's stdio — the module
// itself never touches a socket. The MCP handshake on the socket is identical
// to a native plugin's, so everything downstream (dispatcher, roster, cache
// dir) is unchanged.

import { readFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";

import { log } from "../util/logger.js";
import { checkRunnerPerms, materializeRunner } from "../wasmassets/materialize.js";
import { allocCacheDir, persistentEnv } from "./cache.js";
import { sanitizedHostEnv } from "./env.js";
import {
  allocSocketPath,
  disabledErr,
  fileExists,
  handshakeSocket,
  socketDir,
  socketReadyTimeoutMs,
  spawnPluginProcess,
  Plugin,
  type Manager,
} from "./manager.js";
import { newMCPClient } from "./mcpclient.js";
import { watchProcess, waitForSocket } from "./process.js";

// startWasm is Manager.StartWasm (see manager.ts for the method).
export async function startWasm(
  m: Manager,
  name: string,
  modulePath: string,
  format: string,
  ...extraEnv: string[]
): Promise<Plugin> {
  if (await m.isDisabled(name)) {
    throw disabledErr(name);
  }

  const { bin: runnerBin, cleanup } = await resolveWasmRunnerBin(m);
  try {
    return await startWasmInner(m, name, modulePath, format, runnerBin, extraEnv);
  } finally {
    await cleanup();
  }
}

async function startWasmInner(
  m: Manager,
  name: string,
  modulePath: string,
  format: string,
  runnerBin: string,
  extraEnv: string[],
): Promise<Plugin> {
  let moduleBytes: Uint8Array;
  try {
    moduleBytes = new Uint8Array(await readFile(modulePath)); // operator-configured manifest path
  } catch (err) {
    throw new Error(`read wasm module: ${(err as Error).message}`);
  }

  try {
    await mkdir(socketDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new Error(`create socket dir: ${(err as Error).message}`);
  }
  const socketPath = allocSocketPath(name);

  const env = [...m.env, ...extraEnv];
  const [cacheDir, ephemeral] = await allocCacheDir(m, name);
  if (cacheDir !== "") {
    env.push("NINE_PLUGIN_CACHE_DIR=" + cacheDir, "NINE_PLUGIN_CACHE_PERSISTENT=" + persistentEnv(!ephemeral));
  }
  env.push("NINE_PLUGIN_SOCKET=" + socketPath);

  const cmd = await spawnPluginProcess(runnerBin, ["--listen", socketPath], [...sanitizedHostEnv(), ...env], true);
  const stdin = cmd.stdin!;
  // The runner reads the module handshake as the first stdin line.
  const hs = JSON.stringify({
    module_b64: Buffer.from(moduleBytes).toString("base64"),
    format,
  });
  const watch = watchProcess(cmd);
  try {
    await stdin.write(hs + "\n");
  } catch (err) {
    cmd.kill("SIGKILL");
    await watch.wait();
    throw new Error(`write module handshake: ${(err as Error).message}`);
  }
  const cleanupFn = async (): Promise<void> => {
    cmd.kill("SIGKILL");
    await watch.wait();
    await rm(socketPath, { force: true }).catch(() => {});
    if (ephemeral && cacheDir !== "") {
      await rm(cacheDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  let desc: Awaited<ReturnType<typeof handshakeSocket>>["desc"];
  let conn: Awaited<ReturnType<typeof handshakeSocket>>["conn"];
  try {
    await waitForSocket(socketPath, socketReadyTimeoutMs, watch);
    ({ desc, conn } = await handshakeSocket(socketPath));
  } catch (err) {
    await cleanupFn();
    throw err;
  }

  const p = new Plugin(
    name,
    newMCPClient(name, socketPath, cmd, watch, conn),
    desc.tools,
    desc.max_concurrent ?? 0,
    cacheDir,
    ephemeral,
  );
  await m.track(p);
  log.info("plugin started", "name", name, "transport", "wasm", "format", format, "tools", desc.tools.length, "max_concurrent", desc.max_concurrent ?? 0);
  return p;
}

// resolveWasmRunnerBin finds the nine-wasm-runner binary: NINE_WASM_RUNNER_BIN,
// then next to the nine binary, then the copy embedded at build time
// (wasmassets tag), materialized into a private 0700 dir as a read-only 0500
// binary. The returned cleanup removes a materialized copy. On-disk runners
// that are group/world-writable are logged as a warning.
async function resolveWasmRunnerBin(m: Manager): Promise<{ bin: string; cleanup: () => Promise<void> }> {
  let cleanup: () => Promise<void> = async () => {};
  const check = async (p: string): Promise<{ bin: string; cleanup: () => Promise<void> }> => {
    const w = await checkRunnerPerms(p);
    if (w !== "") {
      log.warn(w); // the path in w went through logsafe.value
    }
    return { bin: p, cleanup };
  };
  const v = process.env.NINE_WASM_RUNNER_BIN;
  if (v !== undefined && v !== "") {
    return check(v);
  }
  const nineBin = await m.builtinBinary();
  const candidate = path.join(path.dirname(nineBin), "nine-wasm-runner");
  if (await fileExists(candidate)) {
    return check(candidate);
  }
  const [p, cleanupFn] = await materializeRunner();
  if (p !== "") {
    return {
      bin: p,
      cleanup: async () => {
        await cleanup();
        if (cleanupFn !== null) {
          await cleanupFn();
        }
      },
    };
  }
  // Go falls through to this generic message whenever no runner was found.
  throw new Error("wasm-runner binary not found (set NINE_WASM_RUNNER_BIN or build with -tags wasmassets)");
}
