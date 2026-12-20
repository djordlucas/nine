// Port of internal/agent/refs.go.
//
// json.RawMessage maps to `unknown` (the parsed JSON value), so a schema is
// inspected directly rather than unmarshaled.

/**
 * RefMarker is the JSON-Schema extension keyword a tool uses to declare that a
 * string property carries a **file-store path**, not a literal value. Before
 * dispatching, the daemon reads that path out of the store and substitutes the
 * content, so the tool receives the bytes while the model only ever handles a
 * short handle:
 *
 *     "content": {"type": "string", "x-nine-ref": true,
 *                 "description": "File-store path whose content to parse."}
 *
 * This is deliberately **declared, not inferred**. Expanding any argument that
 * merely looks like a path would corrupt tools whose arguments are genuinely
 * paths — read_file(path) would have its path replaced by the file's contents.
 * Only properties a tool marks are ever touched.
 */
export const RefMarker = "x-nine-ref";

/**
 * MaxRefBytes caps how much content one ref expansion may inject into a call's
 * arguments. Refs remove data from the model's context, but the bytes still
 * cross the plugin socket into a subprocess that may buffer them whole, so the
 * expansion needs its own ceiling.
 */
export const MaxRefBytes = 8 << 20; // 8 MiB

/**
 * RefResolver returns the content stored at a file-store path. A non-nil error
 * fails the tool call — an unresolvable ref is a real error the model must see
 * and correct, not something to paper over by passing the raw path through.
 */
export type RefResolver = (signal: AbortSignal | undefined, path: string) => Promise<string> | string;

/**
 * refParams returns the names of the schema's top-level string properties
 * marked with RefMarker, sorted for deterministic expansion order. A schema
 * that does not parse yields none — an unreadable schema must not make the
 * dispatcher guess.
 */
export function refParams(schema: unknown): string[] {
  if (schema === undefined || schema === null || schema === "") {
    return [];
  }
  let doc: unknown = schema;
  if (typeof schema === "string") {
    // A raw JSON text (Go json.RawMessage carried as bytes) parses first.
    try {
      doc = JSON.parse(schema);
    } catch {
      return [];
    }
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    return [];
  }
  const props = (doc as { properties?: unknown }).properties;
  if (typeof props !== "object" || props === null || Array.isArray(props)) {
    return [];
  }
  const names: string[] = [];
  for (const [name, prop] of Object.entries(props)) {
    if (typeof prop === "object" && prop !== null && (prop as Record<string, unknown>)[RefMarker] === true) {
      names.push(name);
    }
  }
  names.sort();
  return names;
}
