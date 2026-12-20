import fs from "node:fs/promises";
import { parse as tomlParse } from "smol-toml";
import { log } from "../util/logger.js";
import type { Store } from "../memory/db.js";

// bootstrapSentinel marks a database whose packaged self-model has been applied.
//
// The check is a sentinel rather than "is self/identity set?" because the two
// answer different questions. `self/identity` is set by BootstrapSelfKV on every
// fresh database, so keying on it would mean the packaged file only ever won a
// race with the generic default. The sentinel says *this file already ran here*,
// which is the thing that must happen once.
const bootstrapSentinel = "self/_bootstrapped";

// selfModelSectionKey is where a bootstrap section lands in KV: `[identity]`
// becomes `self/identity`.
//
// One key per section, holding the section's rendered lines — not one key per
// field. The self-model assembler reads whole keys by name
// (internal/selfmodel), so a `self/identity/name` written per the original
// sketch in adr/personality-pattern.md §4.2.2 would never reach a turn: the
// model would be handed the generic `self/identity` instead, and the packaged
// identity would sit in the store unread. Rendering the section into the key the
// assembler already reads is what makes the feature do what it says.
export function selfModelSectionKey(section: string): string {
  return "self/" + section;
}

// BootstrapSelfModel applies the operator's packaged self-model, if one is
// configured and this database has not had it applied before. It reports whether
// it wrote anything.
//
// It runs *before* BootstrapSelfKV, so a file that provides `self/identity`
// keeps the generic default from ever being written — the defaults are a
// fallback for an instance nobody packaged, not a baseline to be overwritten.
//
// A malformed file is an error and stops the boot. The alternative — log it and
// carry on — starts an instance that believes it is generic Nine while its
// operator believes it is Alice, and the difference only surfaces in what the
// model says about itself much later.
export async function bootstrapSelfModel(store: Store | null, path: string): Promise<boolean> {
  if (store === null || path.trim() === "") {
    return false;
  }

  let found: boolean;
  try {
    [, found] = store.get(bootstrapSentinel);
  } catch (err) {
    throw new Error(`check ${bootstrapSentinel}: ${(err as Error).message}`, { cause: err });
  }
  if (found) {
    return false;
  }

  let data: Buffer;
  try {
    data = await fs.readFile(path); // operator-configured path
  } catch (err) {
    if (typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === "ENOENT") {
      // A configured path that is not there is a deployment mistake worth
      // naming, but not one worth refusing to boot over: the instance still
      // runs, with the defaults, and the log says why it is generic.
      log.warn("self-model bootstrap file not found; using defaults", "path", path);
      return false;
    }
    throw new Error(`read self-model bootstrap ${path}: ${(err as Error).message}`, { cause: err });
  }

  // BurntSushi/toml Unmarshal into map[string]any; smol-toml's parse is the
  // same shape (tables → nested records, integers/floats → number).
  let doc: Record<string, unknown>;
  try {
    doc = tomlParse(data.toString("utf8")) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`parse self-model bootstrap ${path}: ${(err as Error).message}`, { cause: err });
  }

  let entries: Record<string, string>;
  try {
    entries = renderSelfModel(doc);
  } catch (err) {
    throw new Error(`self-model bootstrap ${path}: ${(err as Error).message}`, { cause: err });
  }
  if (Object.keys(entries).length === 0) {
    log.warn("self-model bootstrap file has no sections; using defaults", "path", path);
    return false;
  }

  // The sentinel is written last. A failure part-way leaves it unset, so the
  // next boot retries the whole file rather than resuming into a half-applied
  // self-model nobody can tell from a complete one.
  const keys = Object.keys(entries).sort();
  for (const k of keys) {
    try {
      store.set(k, entries[k]!);
    } catch (err) {
      throw new Error(`write ${k}: ${(err as Error).message}`, { cause: err });
    }
  }
  try {
    store.set(bootstrapSentinel, "true");
  } catch (err) {
    throw new Error(`write ${bootstrapSentinel}: ${(err as Error).message}`, { cause: err });
  }

  log.info("applied packaged self-model", "path", path, "keys", keys.length);
  return true;
}

// renderSelfModel turns a parsed bootstrap file into KV entries.
//
// A table becomes one entry holding `field: value` lines, sorted so the same
// file always produces the same text. A scalar at the top level becomes its own
// entry, which is how a file can set `self/identity` directly without inventing
// a section for it.
export function renderSelfModel(doc: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(doc)) {
    const section = name.trim();
    if (section === "" || section.includes("/")) {
      throw new Error(`section ${JSON.stringify(name)}: a name must be non-empty and carry no "/"`);
    }
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && !(raw instanceof Date)) {
      let body: string;
      try {
        body = renderSection(raw as Record<string, unknown>);
      } catch (err) {
        throw new Error(`section ${JSON.stringify(section)}: ${(err as Error).message}`, { cause: err });
      }
      if (body !== "") {
        out[selfModelSectionKey(section)] = body;
      }
    } else {
      try {
        out[selfModelSectionKey(section)] = renderScalar(raw);
      } catch (err) {
        throw new Error(`key ${JSON.stringify(section)}: ${(err as Error).message}`, { cause: err });
      }
    }
  }
  return out;
}

// renderSection renders one table's fields as `name: value` lines.
function renderSection(tbl: Record<string, unknown>): string {
  const fields = Object.keys(tbl).sort();
  const lines: string[] = [];
  for (const f of fields) {
    let s: string;
    try {
      s = renderScalar(tbl[f]);
    } catch (err) {
      throw new Error(`field ${JSON.stringify(f)}: ${(err as Error).message}`, { cause: err });
    }
    lines.push(`${f}: ${s}`);
  }
  return lines.join("\n");
}

// renderScalar renders one value as the text a model will read.
//
// A nested table is refused rather than flattened: the self-model is prose a
// model reads, and a two-level structure has no sensible rendering into it. The
// error names the field, so the fix is obvious.
//
// Note: smol-toml decodes every TOML number as a JS number, where BurntSushi
// distinguished int64 from float64; both render identically through String()
// for the values a self-model file holds (5 → "5" either way).
function renderScalar(v: unknown): string {
  if (typeof v === "string") {
    return v;
  }
  if (typeof v === "boolean") {
    return v ? "true" : "false";
  }
  if (typeof v === "number") {
    return String(v);
  }
  if (Array.isArray(v)) {
    const parts: string[] = [];
    for (const e of v) {
      parts.push(renderScalar(e));
    }
    return parts.join(", ");
  }
  if (typeof v === "object" && v !== null) {
    if (v instanceof Date) {
      // Go's default branch: fmt.Sprintf("%v", time.Time)
      return String(v);
    }
    throw new Error("nested tables are not supported in a self-model file");
  }
  return String(v);
}
