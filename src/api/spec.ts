// Ported from internal/api/spec.go — serving the OpenAPI document itself.
//
// specYAML is the OpenAPI 3.1 document, and the source of truth for this API:
// internal/api/apigen is generated from it (not ported here; the route table
// is derived from this same file at startup, so a handler that disagrees with
// it still cannot drift). Serving the file means the running server hands out
// exactly the document its own routes were derived from.
import { existsSync, readFileSync } from "node:fs";
import { parse as parseYAML } from "yaml";

import { apiBasePath, jsonEncode, writeError, type Handler, type Request, type ResponseWriter, type ServeMux, type Server } from "./server.js";

function specFileURL(): URL {
  // Works from src/api (vitest/tsx) and from dist/api (build): the yaml is
  // not compiled, so dist falls back to the source copy.
  const candidates = [
    new URL("./openapi.yaml", import.meta.url),
    new URL("../../src/api/openapi.yaml", import.meta.url),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return candidates[0]!;
}

/** specYAML is the embedded openapi.yaml (Go's //go:embed openapi.yaml). */
export function specYAML(): Uint8Array {
  return readFileSync(specFileURL());
}

let specDocCache: unknown = null;

/** loadOpenAPIDoc parses the document once; the router and the validator share it. */
export function loadOpenAPIDoc(): Record<string, unknown> {
  if (specDocCache === null) {
    specDocCache = parseYAML(new TextDecoder().decode(specYAML()), { maxAliasCount: -1 }) as Record<string, unknown>;
  }
  return specDocCache as Record<string, unknown>;
}

let specJSONDone = false;
let specJSONCache: Uint8Array | null = null;
let specJSONErr: Error | null = null;

/** Recursively sorts object keys: Go marshals map[string]any with sorted keys. */
function sortKeysDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeysDeep);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = sortKeysDeep((v as Record<string, unknown>)[k]);
    }
    return out;
  }
  return v;
}

/**
 * openAPIJSON renders the document as JSON for tooling that will not read YAML.
 * The conversion runs once and is cached; it cannot fail in practice, since the
 * same bytes are parsed by the router at startup.
 */
export function openAPIJSON(): [Uint8Array | null, Error | null] {
  if (!specJSONDone) {
    specJSONDone = true;
    try {
      const doc = parseYAML(new TextDecoder().decode(specYAML()), { maxAliasCount: -1 });
      specJSONCache = new TextEncoder().encode(jsonEncode(sortKeysDeep(doc)));
    } catch (err) {
      specJSONErr = new Error(`parse embedded openapi.yaml: ${(err as Error).message}`, { cause: err });
    }
  }
  return [specJSONCache, specJSONErr];
}

/**
 * registerSpecRoutes serves the OpenAPI document and a browser for it.
 *
 * The path is /api/v1/openapi rather than /api/v1/docs, which is already the
 * documentation-topic endpoint.
 */
export function registerSpecRoutes(_s: Server, mux: ServeMux): void {
  mux.handleFunc("GET /api/v1/openapi.yaml", (w: ResponseWriter, _r: Request) => {
    w.header.set("Content-Type", "application/yaml");
    w.writeHeader(200);
    w.end(specYAML());
  });

  mux.handleFunc("GET /api/v1/openapi.json", (w: ResponseWriter, _r: Request) => {
    const [body, err] = openAPIJSON();
    if (err || !body) {
      writeError(w, 500, "server_error", (err ?? new Error("no document")).message, null);
      return;
    }
    w.header.set("Content-Type", "application/json");
    w.writeHeader(200);
    w.end(body);
  });

  mux.handleFunc("GET /api/v1/openapi/", (w: ResponseWriter, _r: Request) => {
    w.header.set("Content-Type", "text/html; charset=utf-8");
    w.writeHeader(200);
    w.end(specBrowser);
  });

  // Anything else under the API prefix. ServeMux would otherwise answer with
  // its plain-text default, which a client parsing this API's error envelope
  // cannot decode — every other failure it can see is JSON. The pattern is
  // the least specific under the prefix, so every registered route still
  // wins over it.
  mux.handleFunc(apiBasePath + "/", (w: ResponseWriter, r: Request) => {
    writeError(w, 404, "not_found", "no such endpoint", { path: r.url.pathname });
  });
}

/**
 * specBrowser renders the document with Scalar, which reads OpenAPI 3.1.
 * Swagger UI, which the swaggo integration bundled, only partly supports 3.1.
 *
 * The renderer loads from a CDN, so this page needs network access; the
 * document itself is served from the two routes above and needs none.
 */
export const specBrowser = new TextEncoder().encode(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Nine API</title>
  </head>
  <body>
    <script id="api-reference" data-url="/api/v1/openapi.json"></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
  </body>
</html>
`);

// Handler is re-exported for sibling files that build spec routes.
export type { Handler };
