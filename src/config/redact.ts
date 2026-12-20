/**
 * Port of internal/config/redact.go: the configuration as TOML with every
 * credential replaced by Redacted — what the daemon runs with (the file, then
 * the NINE_* overrides), for display.
 */
import { stringify } from "smol-toml";

import { type Config, type TomlTable, isPlainObject } from "./config.js";

// Redacted marks a secret's place in redactedTOML: the setting is there, its
// value is not shown.
export const Redacted = "(set, hidden)";

// secretKey names a setting whose value is a credential.
const secretKey = /(^|_)(api_key|key|token|secret|password)$/;

// redactedTOML is the configuration the daemon runs with — the file, then the
// NINE_* overrides — as TOML: only what is set, since an unset setting (an
// empty string, a zero, false, an empty list) takes its default, and with
// every credential replaced by Redacted: a key, token, secret or password,
// and each value of an MCP server's env and headers, which carry tokens.
//
// The Go original encodes the struct to TOML, decodes it back into a tree, then
// redacts and prunes; BurntSushi sorts map keys on encode, so the final pass is
// alphabetical within each table — sortKeysDeep reproduces that here.
export function redactedTOML(cfg: Config): string {
  const tree = deepCopy(cfg) as TomlTable;
  redact(tree);
  prune(tree);
  return stringify(sortKeysDeep(tree));
}

function deepCopy(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(deepCopy);
  if (v instanceof Date) return v; // TomlDate: kept as-is so stringify re-emits a datetime
  if (isPlainObject(v)) {
    const o: TomlTable = {};
    for (const [k, val] of Object.entries(v)) o[k] = deepCopy(val);
    return o;
  }
  return v;
}

function redact(v: unknown): void {
  if (isPlainObject(v)) {
    for (const k of Object.keys(v)) {
      const val = v[k];
      if (typeof val === "string") {
        if (val !== "" && secretKey.test(k) && k !== "key_path") {
          v[k] = Redacted;
        }
      } else if (isPlainObject(val)) {
        if (k === "env" || k === "headers") {
          for (const [name, s] of Object.entries(val)) {
            if (typeof s === "string" && s !== "") {
              val[name] = Redacted;
            }
          }
          continue;
        }
        redact(val);
      } else {
        redact(val);
      }
    }
  } else if (Array.isArray(v)) {
    for (const e of v) {
      redact(e);
    }
  }
}

// prune drops what is unset from a decoded TOML tree, and a table left empty.
function prune(m: TomlTable): void {
  for (const k of Object.keys(m)) {
    const v = m[k];
    if (isPlainObject(v)) {
      prune(v);
      if (Object.keys(v).length === 0) {
        delete m[k];
      }
    } else if (Array.isArray(v)) {
      for (const e of v) {
        if (isPlainObject(e)) prune(e);
      }
      if (v.length === 0) {
        delete m[k];
      }
    } else if (v === "" || v === false || v === 0 || v === null || v === undefined) {
      // string "", bool false, int64/float64 0, and the null/undefined the
      // decoder uses for absent slices and maps (Go's nil, which BurntSushi
      // skips or encodes as an empty value that prune would drop anyway).
      delete m[k];
    }
  }
}

// sortKeysDeep sorts object keys alphabetically at every level, matching
// BurntSushi's deterministic map encoding.
function sortKeysDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeysDeep);
  if (isPlainObject(v)) {
    const o: TomlTable = {};
    for (const k of Object.keys(v).sort()) {
      o[k] = sortKeysDeep(v[k]);
    }
    return o;
  }
  return v;
}
