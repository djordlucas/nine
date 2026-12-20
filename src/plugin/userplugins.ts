// Port of internal/plugin/userplugins.go.

import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { log } from "../util/logger.js";
import { sprintf, type DescribeResult, type ToolDefinition } from "./contract.js";
import { discoverPlugins, loadManifest, type Manifest } from "./manifest.js";
import {
  ErrPluginDisabled,
  TransportStdio,
  fileExists,
  probeTransport,
  type Manager,
  type Plugin,
  type UserPluginStatus,
} from "./manager.js";
import { startWasm } from "./wasm_plugin.js";

// loadUserPlugins discovers and starts operator plugins from dir and remembers
// dir for later reloadUserPlugins calls. It is the boot entry point; an empty or
// absent dir loads nothing. See loadUserPluginsFrom for the per-plugin contract.
export async function loadUserPlugins(m: Manager, dir: string): Promise<void> {
  await m.mu.withLock(() => {
    m.userDir = dir;
  });
  await loadUserPluginsFrom(m, dir);
}

// reloadUserPlugins re-runs discovery against the directory last passed to
// loadUserPlugins: it stops every currently-running user plugin, then loads the
// directory afresh. Built-in plugins are untouched. Newly-started plugins are
// picked up by subsequently-built agent loops (the builder reads running() at
// build time); turns already in flight keep the tool set they started with.
export async function reloadUserPlugins(m: Manager): Promise<void> {
  const dir = await m.mu.withLock(() => m.userDir);
  await loadUserPluginsFrom(m, dir);
}

// loadUserPluginsFrom reconciles running user plugins to what dir declares. It
// first stops any running user plugins (a no-op on first boot), then for each
// discovered candidate, in deterministic name order:
//
//  1. A malformed manifest or missing binary is recorded as skipped — the binary
//     is never executed.
//  2. The binary is probed through the MCP handshake; a non-MCP binary is
//     recorded as skipped.
//  3. Its tools are checked against every already-running plugin (built-in first,
//     then earlier-accepted user plugins). Any collision skips the whole plugin —
//     no override, ever.
//  4. Otherwise it is started and tracked as a user plugin.
//
// Any single failure is surfaced (logged at ERROR and kept in the status) but
// never aborts the others, so one bad drop-in cannot take the daemon down.
export async function loadUserPluginsFrom(m: Manager, dir: string): Promise<void> {
  for (const p of await m.running()) {
    if (p.user) {
      await m.stop(p); // best-effort; we are replacing it
    }
  }

  const status: UserPluginStatus[] = [];
  for (const d of await discoverPlugins(dir)) {
    const st: UserPluginStatus = { name: d.name, manifest: d.manifestPath, loaded: false };

    if (d.err !== null) {
      st.error = d.err.message;
      log.error("skipping user plugin", "name", d.name, "manifest", d.manifestPath, "err", d.err);
      status.push(st);
      continue;
    }

    // Checked before Probe, which would otherwise spawn the binary just to
    // refuse it a moment later (R-PLUG.14).
    if (await m.isDisabled(d.name)) {
      st.error = ErrPluginDisabled.message;
      // Recorded as matched so unmatchedDisabled does not report this name
      // as a typo; the roster entry itself comes from st, not from there.
      await m.noteDisabledSkip(d.name);
      log.info("skipping user plugin: disabled by config", "name", d.name);
      status.push(st);
      continue;
    }

    // Operator settings (docs/plugin-capabilities.md §3) apply to user plugins,
    // which otherwise receive no environment. Probe gets the manager env plus
    // the settings; start prepends the manager env itself, so it gets settings
    // alone. The manifest's transport selects the wire: socket HTTP by
    // default, stdio when declared (R-PLUG.1, adr/modular_nine.md §9.6).
    const extra = await m.envFor(d.name);

    // Wasm-artifact plugins (adr/wasm-agents.md P3) are hosted by the
    // wasm-runner, not exec'd, so there is no binary to probe; the MCP
    // handshake at start validates the module instead.
    if (d.wasmPath !== "") {
      let p: Plugin;
      try {
        p = await startWasm(m, d.name, d.wasmPath, d.format, ...extra);
      } catch (err) {
        st.error = (err as Error).message;
        log.error("skipping user plugin: wasm start failed", "name", d.name, "path", d.wasmPath, "err", err);
        status.push(st);
        continue;
      }
      p.user = true;
      // NB: the Go original records the wasm plugin's status with Loaded left
      // false and no tools — quirk preserved verbatim.
      status.push({ name: d.name, manifest: d.manifestPath, loaded: false });
      continue;
    }

    const probeEnv = [...m.env, ...extra];
    let desc: DescribeResult;
    try {
      desc = await probeTransport(d.binaryPath, d.transport, ...probeEnv);
    } catch (err) {
      st.error = (err as Error).message;
      log.error("skipping user plugin: not a valid MCP plugin", "name", d.name, "path", d.binaryPath, "err", err);
      status.push(st);
      continue;
    }

    const [owner, tool] = await firstToolCollision(m, desc.tools);
    if (tool !== "") {
      st.error = sprintf("tool %q already provided by %q", tool, owner);
      log.error("skipping user plugin: tool collision", "name", d.name, "tool", tool, "owner", owner);
      status.push(st);
      continue;
    }

    let p: Plugin;
    try {
      if (d.transport === TransportStdio) {
        p = await m.startStdio(d.binaryPath, ...extra);
      } else {
        p = await m.start(d.binaryPath, ...extra);
      }
    } catch (err) {
      st.error = (err as Error).message;
      log.error("skipping user plugin: start failed", "name", d.name, "path", d.binaryPath, "err", err);
      status.push(st);
      continue;
    }
    p.user = true;

    // Health gate (adr/agents-concept.md A7): the plugin answered the
    // spawn handshake, but its tools are exposed only once it answers on
    // its live connection too — a plugin that died between the two is
    // stopped here and recorded skipped, never half-exposed.
    try {
      await m.healthCheck(undefined, p);
    } catch (err) {
      st.error = (err as Error).message;
      await m.stop(p);
      log.error("skipping user plugin: health check failed", "name", d.name, "err", err);
      status.push(st);
      continue;
    }

    st.loaded = true;
    st.tools = toolNames(desc.tools);
    status.push(st);
    log.info("user plugin loaded", "name", d.name, "tools", desc.tools.length);
  }

  await m.mu.withLock(() => {
    m.userStatusRows = status;
  });

  let loaded = 0;
  for (const s of status) {
    if (s.loaded) {
      loaded++;
    }
  }
  log.info("seeded user plugins", "dir", dir, "loaded", loaded, "skipped", status.length - loaded);
}

// firstToolCollision returns the owning plugin and tool name of the first tool in
// tools whose name is already advertised by a running plugin, or ("","") if none
// collide. Because accepted user plugins are running by the time the next is
// checked, this also settles user-vs-user collisions in favor of the first loaded.
export async function firstToolCollision(m: Manager, tools: ToolDefinition[]): Promise<[owner: string, tool: string]> {
  const owners: Record<string, string> = {};
  for (const p of await m.running()) {
    for (const t of p.tools) {
      owners[t.name] = p.name;
    }
  }
  for (const t of tools) {
    const o = owners[t.name];
    if (o !== undefined) {
      return [o, t.name];
    }
  }
  return ["", ""];
}

// toolNames extracts the tool names from a set of definitions. Go returns nil for
// an empty set (omitted from the wire by omitempty); undefined does the same here.
export function toolNames(tools: ToolDefinition[]): string[] | undefined {
  if (tools.length === 0) {
    return undefined;
  }
  return tools.map((t) => t.name);
}

// installUserPlugin installs a user plugin into a running Nine
// (adr/agents-concept.md A7, Q19/Q20): files (manifest + entrypoint + any
// sidecars, keyed by relative path) are staged beside the user dir, vetted —
// disabled-list, MCP handshake probe, tool collision against every running
// plugin — then moved into place and the existing reload runs, so the plugin's
// tools reach sessions from their next turn (Q32). Nothing is overwritten: an
// existing file at a target path is a refusal. It returns the plugin name.
//
// files values are raw bytes; the wire carries them base64 (see
// protocol.newPluginInstallMsg). The caller is the operator surface — the
// daemon never exposes this to a model tool.
export async function installUserPlugin(m: Manager, files: Record<string, Uint8Array>): Promise<string> {
  const dir = await m.mu.withLock(() => m.userDir);
  if (dir === "") {
    throw new Error("plugin install: no user plugin directory is configured ([plugins].user_dir)");
  }
  const entries = Object.entries(files);
  if (entries.length === 0) {
    throw new Error("plugin install: no files");
  }

  // Exactly one top-level manifest; every path relative and inside the dir.
  let manifestName = "";
  const names: string[] = [];
  for (const [name] of entries) {
    const clean = path.normalize(name); // filepath.Clean
    if (
      name === "" ||
      path.isAbsolute(name) ||
      clean === "." ||
      clean === ".." ||
      clean.startsWith(".." + path.sep) ||
      clean.startsWith("/")
    ) {
      throw new Error(sprintf("plugin install: refusing unsafe path %q", name));
    }
    if (path.extname(clean) === ".toml" && !clean.includes(path.sep)) {
      if (manifestName !== "") {
        throw new Error(sprintf("plugin install: one manifest per install, got %q and %q", manifestName, clean));
      }
      manifestName = clean;
    }
    names.push(clean);
  }
  if (manifestName === "") {
    throw new Error("plugin install: a <name>.toml manifest is required");
  }
  const name = manifestName.slice(0, manifestName.length - ".toml".length); // strings.TrimSuffix
  if (name === "" || name.startsWith(".")) {
    throw new Error(sprintf("plugin install: bad manifest name %q", manifestName));
  }

  const disabled = await m.mu.withLock(() => m.disabled[name] === true);
  if (disabled) {
    throw new Error(sprintf("plugin install: %q is disabled by config ([plugins] disabled)", name));
  }

  // An existing file at any target path means the plugin (or something else)
  // is already installed under it — refuse rather than overwrite.
  for (const n of names) {
    if (await fileExists(path.join(dir, n))) {
      throw new Error(`plugin install: ${n} already exists in the user dir — remove or reload it first`);
    }
  }

  // Stage, vet, then move into place: a rejected install leaves no trace.
  let stagingSuffix: string;
  try {
    stagingSuffix = randomBytes(4).toString("hex");
  } catch (err) {
    throw new Error(`plugin install: ${(err as Error).message}`);
  }
  const staging = path.join(dir, ".install-" + stagingSuffix);
  try {
    await mkdir(staging, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw err;
  }
  const cleanup = (): Promise<void> => rm(staging, { recursive: true, force: true }).catch(() => {});
  try {
    const manifestPath = path.join(staging, manifestName);
    // Go indexes files[manifestName] with the *cleaned* name; a key that only
    // differs by cleaning (e.g. "./x.toml") yields nil there — an empty file here.
    await writeFile(manifestPath, files[manifestName] ?? new Uint8Array(0), { mode: 0o600 });
    let mf: Manifest;
    try {
      mf = await loadManifest(manifestPath);
    } catch (err) {
      throw new Error(`plugin install: ${(err as Error).message}`);
    }
    for (const n of names) {
      if (n === manifestName) {
        continue;
      }
      const dst = path.join(staging, n);
      await mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
      let mode = 0o600;
      if (path.normalize(mf.entrypoint) === n || path.normalize("./" + mf.entrypoint) === n) {
        mode = 0o755; // the entrypoint must be executable
      }
      await writeFile(dst, files[n] ?? new Uint8Array(0), { mode });
    }

    // Vet like the boot load does: the binary must pass the MCP handshake
    // (the probe) and advertise no tool a running plugin already owns.
    let bin = mf.entrypoint;
    if (!path.isAbsolute(bin)) {
      bin = path.join(staging, bin);
    }
    let desc: DescribeResult;
    try {
      desc = await probeTransport(bin, mf.transport ?? "", ...(await m.envFor(name)));
    } catch (err) {
      throw new Error(sprintf("plugin install: %q is not a valid MCP plugin: %w", name, err));
    }
    const [owner, tool] = await firstToolCollision(m, desc.tools);
    if (tool !== "") {
      throw new Error(sprintf("plugin install: tool %q already provided by %q", tool, owner));
    }

    // Move into place, then reload so the plugin starts and its tools are
    // granted to running sessions from their next turn (Q32).
    for (const n of names) {
      try {
        await rename(path.join(staging, n), path.join(dir, n));
      } catch (err) {
        throw new Error(sprintf("plugin install: move %s: %w", n, err));
      }
    }
    await rm(staging, { force: true }).catch(() => {}); // now empty
    await loadUserPluginsFrom(m, dir);

    const all = await m.userStatus();
    const st = all.find((s) => s.name === name || s.manifest === path.join(dir, manifestName));
    if (st === undefined) {
      throw new Error(sprintf("plugin install: %q was written but did not load (see `nine plugins`)", name));
    }
    if (!st.loaded) {
      throw new Error(sprintf("plugin install: %q did not load: %s", name, st.error ?? ""));
    }
    log.info("user plugin installed", "name", name, "tools", st.tools?.length ?? 0);
    return name;
  } finally {
    await cleanup();
  }
}
