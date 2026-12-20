// Port of internal/cli/plugins.go.
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";

import { socketPath, type Config } from "../config/index.js";
import { loadManifest } from "../plugin/manifest.js";
import { probeAny, probeTransport } from "../plugin/manager.js";
import { canConnect, Client, type PluginStatus } from "../protocol/index.js";
import { TarReader, type TarHeader } from "./archive.js";
import { CLI } from "./commands.js";
import { asError, goErrText, goFprint, goFprintln, type WriteLike } from "./index.js";
import "./processes.js"; // installs dialDaemon on CLI
import { relPath } from "./skills.js"; // TS2307 until skills.ts is ported (it is — sibling file)
import { patchClass } from "../util/patch.js";

declare module "./commands.js" {
  interface CLI {
    plugins(cfg: Config): Promise<Error | null>;
    pluginsReload(cfg: Config): Promise<Error | null>;
    pluginValidate(cfg: Config, path: string): Promise<Error | null>;
    pluginInstall(cfg: Config, src: string): Promise<Error | null>;
    validatePluginDir(dir: string): Promise<Error | null>;
    validateManifest(manifestPath: string): Promise<Error | null>;
    validateBinary(binPath: string): Promise<Error | null>;
    probeManifest(manifestPath: string): Promise<string[]>;
  }
}

// Plugins prints the daemon's plugin roster: built-in and user plugins that are
// loaded, plus any user plugins that were skipped at boot with the reason. It
// requires a running daemon — the roster is live state, not something the CLI can
// derive on its own.
patchClass(() => CLI, "plugins", async function (this: CLI, cfg: Config): Promise<Error | null> {
  const sock = socketPath(cfg);
  if (!(await canConnect(sock))) {
    goFprintln(this.out, "no daemon running");
    return null;
  }
  let cl: Client;
  try {
    cl = await Client.connect(sock);
  } catch (e) {
    return new Error(`connect: ${goErrText(e)}`, { cause: e });
  }
  try {
    const plugins = await cl.listPlugins();
    printPlugins(this.out, plugins);
    return null;
  } catch (e) {
    return new Error(`list plugins: ${goErrText(e)}`, { cause: e });
  } finally {
    cl.close(); // defer cl.Close() //nolint:errcheck
  }
});

// PluginsReload asks the daemon to re-scan the user-plugin directory and reload
// it, then prints the resulting roster. Built-in plugins are untouched.
patchClass(() => CLI, "pluginsReload", async function (this: CLI, cfg: Config): Promise<Error | null> {
  const sock = socketPath(cfg);
  if (!(await canConnect(sock))) {
    goFprintln(this.out, "no daemon running; nothing to reload");
    return null;
  }
  let cl: Client;
  try {
    cl = await Client.connect(sock);
  } catch (e) {
    return new Error(`connect: ${goErrText(e)}`, { cause: e });
  }
  try {
    const plugins = await cl.reloadPlugins();
    goFprintln(this.out, "Reloaded user plugins.");
    printPlugins(this.out, plugins);
    return null;
  } catch (e) {
    return new Error(`reload plugins: ${goErrText(e)}`, { cause: e });
  } finally {
    cl.close(); // defer cl.Close() //nolint:errcheck
  }
});

// printPlugins renders a plugin roster, built-ins first, then user plugins, with
// a trailing note for any that were skipped.
function printPlugins(out: WriteLike, plugins: PluginStatus[]): void {
  if (plugins.length === 0) {
    goFprintln(out, "No plugins loaded.");
    return;
  }
  let skipped = 0;
  let disabled = 0;
  for (const p of plugins) {
    if (p.loaded) {
      let tools = "";
      if (p.tools !== undefined && p.tools.length > 0) {
        tools = "  [" + p.tools.join(", ") + "]";
      }
      goFprint(out, "  ok    %-14s %-8s%s\n", p.name, p.source, tools);
      continue;
    }
    // A plugin the operator switched off is not a failure, and reading it as
    // one sends people hunting for a fault that is not there.
    if (p.disabled) {
      disabled++;
      goFprint(out, "  off   %-14s %-8s disabled in [plugins].disabled\n", p.name, p.source);
      continue;
    }
    skipped++;
    goFprint(out, "  SKIP  %-14s %-8s %s\n", p.name, p.source, p.error ?? "");
  }
  if (skipped > 0) {
    goFprint(out, "\n%d plugin(s) skipped; the daemon is running without them.\n", skipped);
  }
  if (disabled > 0) {
    goFprint(out, "\n%d plugin(s) disabled by config.\n", disabled);
  }
}

// PluginValidate runs the same handshake the daemon uses at load time against a
// user plugin, without adding it — a local check that needs no running daemon.
//
// With no path it validates the configured [plugins].user_dir. A path may be a
// directory (validate every manifest in it), a `.toml` manifest, or a plugin
// binary directly.
patchClass(() => CLI, "pluginValidate", async function (this: CLI, cfg: Config, p: string): Promise<Error | null> {
  let target = p;
  if (target === "") {
    target = cfg.plugins.user_dir;
    if (target === "") {
      return new Error("no path given and [plugins].user_dir is not set in nine.toml");
    }
  }

  let info;
  try {
    info = await stat(target);
  } catch (e) {
    return asError(e); // Go: if err != nil { return err }
  }

  if (info.isDirectory()) {
    return this.validatePluginDir(target);
  }
  if (path.extname(target) === ".toml") {
    return this.validateManifest(target);
  }
  return this.validateBinary(target);
});

// validatePluginDir validates every manifest found in dir and reports duplicate
// tool names across the set (the daemon rejects such collisions at load).
patchClass(() => CLI, "validatePluginDir", async function (this: CLI, dir: string): Promise<Error | null> {
  // filepath.Glob(dir/*.toml): top-level *.toml entries, sorted by name.
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    return asError(e); // Go: if err != nil { return err }
  }
  const manifests = entries
    .filter((e) => e.name.endsWith(".toml"))
    .map((e) => path.join(dir, e.name))
    .sort();
  if (manifests.length === 0) {
    goFprint(this.out, "No plugin manifests found in %s\n", dir);
    goFprint(this.out, "Expected %s/<name>.toml beside each plugin binary.\n", dir);
    return null;
  }

  const claimed = new Map<string, string>(); // tool name → manifest that claimed it
  let bad = 0;
  for (const mf of manifests) {
    let tools: string[];
    try {
      tools = await this.probeManifest(mf);
    } catch (e) {
      bad++;
      goFprint(this.out, "  FAIL  %s\n          %s\n", relPath(mf), goErrText(e));
      continue;
    }
    const dup = firstClaimed(tools, claimed, relPath(mf));
    if (dup !== "") {
      bad++;
      goFprint(this.out, "  FAIL  %s\n          %s\n", relPath(mf), dup);
      continue;
    }
    goFprint(this.out, "  ok    %-24s [%s]\n", relPath(mf), tools.join(", "));
  }

  goFprint(this.out, "\n%d manifest(s) checked, %d invalid.\n", manifests.length, bad);
  if (bad > 0) {
    goFprint(this.out, "Invalid plugins are skipped at boot; the daemon still starts without them.\n");
    return new Error(`${bad} plugin(s) failed validation`);
  }
  return null;
});

patchClass(() => CLI, "validateManifest", async function (this: CLI, manifestPath: string): Promise<Error | null> {
  let tools: string[];
  try {
    tools = await this.probeManifest(manifestPath);
  } catch (e) {
    goFprint(this.out, "  FAIL  %s\n          %s\n", relPath(manifestPath), goErrText(e));
    return new Error("plugin failed validation");
  }
  goFprint(this.out, "  ok    %s  [%s]\n", relPath(manifestPath), tools.join(", "));
  return null;
});

patchClass(() => CLI, "validateBinary", async function (this: CLI, binPath: string): Promise<Error | null> {
  // A bare binary has no manifest to say which transport it speaks, so try
  // both: socket HTTP (the default) first, stdio as the fallback.
  let desc;
  try {
    desc = await probeAny(binPath);
  } catch (e) {
    goFprint(this.out, "  FAIL  %s\n          %s\n", relPath(binPath), goErrText(e));
    return new Error("plugin failed validation");
  }
  const names = desc.tools.map((t) => t.name);
  goFprint(this.out, "  ok    %s  [%s]\n", relPath(binPath), names.join(", "));
  return null;
});

// probeManifest loads a manifest, resolves its entrypoint, and probes the binary,
// returning the advertised tool names.
patchClass(() => CLI, "probeManifest", async function (this: CLI, manifestPath: string): Promise<string[]> {
  const m = await loadManifest(manifestPath);
  let bin = m.entrypoint;
  if (!path.isAbsolute(bin)) {
    bin = path.join(path.dirname(manifestPath), bin);
  }
  try {
    await stat(bin);
  } catch (e) {
    throw new Error(`entrypoint ${JSON.stringify(m.entrypoint)} not found: ${goErrText(e)}`, { cause: e });
  }
  const desc = await probeTransport(bin, m.transport ?? "");
  return desc.tools.map((t) => t.name);
});

// firstClaimed records each tool under owner and returns a message for the first
// tool already claimed by an earlier manifest, or "" when none collide.
function firstClaimed(tools: string[], claimed: Map<string, string>, owner: string): string {
  for (const t of tools) {
    const prev = claimed.get(t);
    if (prev !== undefined) {
      return `tool ${JSON.stringify(t)} already claimed by ${prev}`;
    }
  }
  for (const t of tools) {
    claimed.set(t, owner);
  }
  return "";
}

// PluginInstall installs a user plugin into the running daemon
// (adr/agents-concept.md A7, Q19/Q20): the source is a directory of plugin
// files, a single manifest/binary, or a URL (a .tar.gz is extracted; anything
// else is fetched as one file). The files go to the daemon, which vets them —
// disabled list, MCP handshake, tool collision — lands them in
// [plugins].user_dir and reloads, so the tools reach running sessions from the
// next turn (Q32).
patchClass(() => CLI, "pluginInstall", async function (this: CLI, cfg: Config, src: string): Promise<Error | null> {
  let files: Record<string, Uint8Array>;
  try {
    files = await pluginInstallFiles(src);
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    const plugins = await cl.installPlugin(files);
    goFprintln(this.out, "Installed plugin; running sessions get its tools from the next turn.");
    printPlugins(this.out, plugins);
    return null;
  } catch (e) {
    return new Error(`install plugin: ${goErrText(e)}`, { cause: e });
  } finally {
    done();
  }
});

// pluginInstallFiles gathers the files to upload from a local path or a URL.
// Keys are paths relative to the plugin root (the manifest sits at the top).
async function pluginInstallFiles(src: string): Promise<Record<string, Uint8Array>> {
  if (src.startsWith("http://") || src.startsWith("https://")) {
    return fetchPluginFiles(src);
  }
  let info;
  try {
    info = await stat(src);
  } catch (e) {
    throw new Error(`plugin install: ${goErrText(e)}`, { cause: e });
  }
  const out: Record<string, Uint8Array> = {};
  if (!info.isDirectory()) {
    out[path.basename(src)] = new Uint8Array(await readFile(src));
    return out;
  }
  // Walk with ReadDir (never follows symlinks: a symlinked entry is skipped,
  // not traversed) so the uploaded set is exactly what the operator sees.
  const walk = async (dir: string, rel: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const p = path.join(dir, e.name);
      const r = rel !== "" ? rel + "/" + e.name : e.name;
      if (e.isDirectory()) {
        await walk(p, r);
        continue;
      }
      if (!e.isFile()) {
        continue; // symlink, socket, …: not uploaded (Go: !e.Type().IsRegular())
      }
      out[r] = new Uint8Array(await readFile(p));
    }
  };
  await walk(src, "");
  return out;
}

// fetchPluginFiles downloads src: a .tar.gz/.tgz is extracted entry by entry;
// anything else lands as a single file named after the URL's last path segment.
async function fetchPluginFiles(url: string): Promise<Record<string, Uint8Array>> {
  let resp: Response;
  try {
    resp = await fetch(url); // http.Get — the operator named the URL
  } catch (e) {
    throw new Error(`plugin install: fetch ${url}: ${goErrText(e)}`, { cause: e });
  }
  if (resp.status !== 200) {
    throw new Error(`plugin install: fetch ${url}: ${resp.status} ${resp.statusText}`); // resp.Status
  }
  const body = Buffer.from(await resp.arrayBuffer());
  const lower = url.toLowerCase();
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
    let unzipped: Buffer;
    try {
      unzipped = gunzipSync(body);
    } catch (e) {
      throw new Error(`plugin install: ${url} is not gzip: ${goErrText(e)}`, { cause: e });
    }
    const out: Record<string, Uint8Array> = {};
    const tr = new TarReader(Readable.from([unzipped]));
    for (;;) {
      const hdr: TarHeader | null = await tr.next();
      if (hdr === null) return out;
      if (hdr.typeflag !== 0x30) {
        continue; // tar.TypeReg
      }
      const name = path.posix.normalize(hdr.name); // filepath.Clean
      if (name.startsWith("..") || path.posix.isAbsolute(name)) {
        throw new Error(`plugin install: refusing unsafe archive path ${JSON.stringify(hdr.name)}`);
      }
      out[name] = new Uint8Array(await tr.readData(hdr.size));
    }
  }
  const pathPart = url.split("?")[0] ?? "";
  let name = path.posix.basename(pathPart); // path.Base(strings.Split(url, "?")[0])
  if (name === "/" || name === "." || name === "") {
    name = "plugin.toml";
  }
  return { [name]: new Uint8Array(body) };
}
