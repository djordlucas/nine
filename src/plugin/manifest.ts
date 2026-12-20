// Port of internal/plugin/manifest.go.

import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";

import { sprintf } from "./contract.js";
import { TransportHTTP, TransportStdio } from "./manager.js";

// Manifest is a user plugin's sidecar TOML (`<name>.toml`). It is the gate that
// proves an executable is meant to be run as a Nine plugin: a binary without a
// manifest beside it is never executed. The manifest declares intent only — the
// authoritative tool list still comes from plugin.describe at load time — so it
// needs just a name and an entrypoint.
//
// Property names are the Go `toml` tags verbatim.
export interface Manifest {
  // Name is the declared plugin identity, surfaced in `nine plugins`.
  name: string;
  // Entrypoint is the path to the plugin binary, resolved relative to the
  // manifest file's directory (e.g. "./weather").
  entrypoint: string;
  // Wasm is the path to a Wasm plugin module (wasip1 core module or wasip2
  // component), resolved like entrypoint; the wasm-runner hosts it instead of
  // spawning a process (adr/wasm-agents.md, P3). Exactly one of entrypoint
  // and wasm must be set. Format is the module kind: "wasip1" (default) or
  // "wasip2".
  wasm?: string;
  format?: string;
  // Transport is how the plugin speaks MCP: "http" (the default) serves
  // streamable HTTP on the socket the daemon allocates (NINE_PLUGIN_SOCKET),
  // concurrent; "stdio" speaks MCP over its stdin/stdout pipes, serial.
  // (adr/modular_nine.md §9.6.)
  transport?: string;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

// LoadManifest reads and validates one manifest file. Name and entrypoint are
// required; transport is optional and must be a known value — a missing or
// malformed field is an error, so an incomplete manifest is caught before its
// binary is ever executed.
export async function loadManifest(manifestPath: string): Promise<Manifest> {
  let text: string;
  try {
    text = await readFile(manifestPath, "utf8");
  } catch (err) {
    throw new Error(`parse manifest: ${(err as Error).message}`);
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(text) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`parse manifest: ${(err as Error).message}`);
  }
  // BurntSushi's md.Undecoded(): keys present in the file but not decoded into
  // the struct. The manifest is flat, so top-level keys are the whole story.
  const known = new Set(["name", "entrypoint", "wasm", "format", "transport"]);
  for (const key of Object.keys(parsed)) {
    if (!known.has(key)) {
      // Go: fmt.Errorf("unknown manifest key %q", undecoded[0].String())
      throw new Error(sprintf("unknown manifest key %q", key));
    }
  }
  const m: Manifest = {
    name: asString(parsed.name) ?? "",
    entrypoint: asString(parsed.entrypoint) ?? "",
  };
  const wasm = asString(parsed.wasm);
  if (wasm !== undefined) m.wasm = wasm;
  const format = asString(parsed.format);
  if (format !== undefined) m.format = format;
  const transport = asString(parsed.transport);
  if (transport !== undefined) m.transport = transport;

  if (m.name === "") {
    throw new Error("manifest missing required field: name");
  }
  if ((m.entrypoint === "") === (m.wasm === "" || m.wasm === undefined)) {
    throw new Error("manifest must declare exactly one of entrypoint (native binary) or wasm (Wasm module)");
  }
  switch (m.format) {
    case undefined:
    case "":
    case "wasip1":
      m.format = "wasip1";
      break;
    case "wasip2":
      break;
    default:
      // Go source escapes the quotes: the message literally contains \"wasip1\".
      throw new Error(sprintf("manifest format %q is not one of \\\"wasip1\\\", \\\"wasip2\\\"", m.format));
  }
  if (m.wasm !== undefined && m.wasm !== "" && m.format === "wasip2" && path.extname(m.wasm) !== ".wasm") {
    throw new Error(sprintf("manifest wasm %q should end in .wasm", m.wasm));
  }
  switch (m.transport) {
    case undefined:
    case "":
    case TransportHTTP:
      m.transport = TransportHTTP;
      break;
    case TransportStdio:
      break;
    default:
      throw new Error(sprintf("manifest transport %q is not one of %q, %q", m.transport, TransportHTTP, TransportStdio));
  }
  return m;
}

// discovered is one candidate user plugin found in the scan directory. err is
// set when the manifest is malformed or its binary is missing — the candidate is
// then reported as skipped rather than executed.
export interface Discovered {
  name: string;
  manifestPath: string;
  binaryPath: string;
  wasmPath: string; // set for wasm-artifact manifests (P3)
  format: string; // "wasip1" | "wasip2"
  transport: string;
  err: Error | null;
}

// discoverPlugins scans dir for `*.toml` manifests (top level only, matching the
// flat sidecar layout) and pairs each with its entrypoint binary. It resolves and
// stat-checks the binary but does not execute anything. Results are sorted by
// name for deterministic load order (which settles user-vs-user tool collisions).
// A missing or empty dir yields no candidates.
export async function discoverPlugins(dir: string): Promise<Discovered[]> {
  if (dir === "") {
    return [];
  }
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return []; // absent dir: user plugins disabled
  }

  const out: Discovered[] = [];
  for (const e of entries) {
    if (e.isDirectory() || path.extname(e.name) !== ".toml") {
      continue;
    }
    const manifestPath = path.join(dir, e.name);
    const name = e.name.slice(0, e.name.length - ".toml".length);
    const d: Discovered = {
      name,
      manifestPath,
      binaryPath: "",
      wasmPath: "",
      format: "",
      transport: "",
      err: null,
    };

    let m: Manifest;
    try {
      m = await loadManifest(manifestPath);
    } catch (err) {
      d.err = err as Error;
      out.push(d);
      continue;
    }
    if (m.name !== "") {
      d.name = m.name;
    }
    d.format = m.format ?? "";
    if (m.wasm !== undefined && m.wasm !== "") {
      let wasm = m.wasm;
      if (!path.isAbsolute(wasm)) {
        wasm = path.join(dir, wasm);
      }
      d.wasmPath = wasm;
      try {
        const info = await stat(wasm);
        if (info.isDirectory()) {
          d.err = new Error(sprintf("wasm artifact %q is a directory, not a module", m.wasm));
        }
      } catch (err) {
        d.err = new Error(sprintf("wasm artifact %q not found: %w", m.wasm, err));
      }
    } else {
      let bin = m.entrypoint;
      if (!path.isAbsolute(bin)) {
        bin = path.join(dir, bin);
      }
      d.binaryPath = bin;
      try {
        const info = await stat(bin);
        if (info.isDirectory()) {
          d.err = new Error(sprintf("entrypoint %q is a directory, not an executable", m.entrypoint));
        }
      } catch (err) {
        d.err = new Error(sprintf("entrypoint %q not found: %w", m.entrypoint, err));
      }
    }
    d.transport = m.transport ?? "";
    out.push(d);
  }

  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}
