// Ported from internal/api/validate.go — spec-driven request validation.
//
// The document already states what a valid request looks like — required body
// fields, page bounds, enum members — and this checks incoming requests against
// it before a handler runs. Without it each of those has to be re-asserted by
// hand in the handlers, which is where the constraints drift apart: the
// document says limit is at most 1000 and only the handler enforces it.
//
// It validates only the operations the document describes. The routes that
// serve the document itself are registered outside it, since they are not
// operations it declares.
//
// kin-openapi / oapi-codegen's nethttp-middleware are Go libraries with no port
// here, so the validator is hand-written against the subset of JSON Schema the
// document uses (type, enum, required, properties, additionalProperties,
// items, minimum/maximum, minLength/maxLength, oneOf/anyOf/allOf, $ref).
import { log } from "../util/logger.js";
import { loadOpenAPIDoc } from "./spec.js";
import { apiBasePath, writeError, type Handler, type MiddlewareFunc, type Request, type ResponseWriter, type Server } from "./server.js";

/**
 * requestValidator builds the validation middleware for the generated routes.
 *
 * A failure here returns the API's own error envelope: the middleware's default
 * is plain text, which a client parsing our errors cannot decode.
 */
export function requestValidator(): [MiddlewareFunc | null, Error | null] {
  let doc: Record<string, unknown>;
  try {
    doc = loadOpenAPIDoc();
  } catch (err) {
    return [null, new Error(`load embedded openapi document: ${(err as Error).message}`, { cause: err })];
  }

  // The document's server URL is templated ({scheme}://{host}:{port}/api/v1),
  // which the validator cannot match a concrete request against — it would
  // look for /skills and be handed /api/v1/skills. Matching the bare base
  // path lets the router strip the prefix and find the operation.
  //
  // Strip the security requirements from this copy of the document.
  //
  // Authentication is authMiddleware's job and runs strictly before this:
  // the middleware chain wraps the mux, and the validator is a middleware
  // inside it. Only the middleware knows whether a token is configured,
  // since nine's bearer auth is optional while the document declares
  // operations secured unconditionally.
  //
  // Removing the requirements is what says that. The alternative — leaving
  // them and supplying a no-op authenticator — is the exact shape
  // GHSA-r277-6w6q-xmqw describes: an authenticator that always succeeds,
  // where a reader cannot tell a deliberate carve-out from a forgotten one,
  // and where moving this middleware outside authMiddleware would silently
  // become a bypass. With no requirements there is no authenticator to stub
  // and nothing to fail open. (The validator below simply never checks
  // security.)
  return [makeValidator(doc), null];
}

/**
 * validationMiddleware returns the validator, or nothing if the embedded
 * document cannot be loaded.
 *
 * Failing open is deliberate: the document ships with the source and is
 * parsed by the router at startup, so this cannot fail in practice. Refusing
 * to start over it would turn an impossible condition into an outage, while
 * every check the handlers already make still runs.
 */
export function validationMiddleware(_s: Server): MiddlewareFunc[] {
  const [validator, err] = requestValidator();
  if (err || !validator) {
    log.error("request validation disabled: could not load the embedded OpenAPI document", "err", err);
    return [];
  }
  return [validator];
}

// ---------------------------------------------------------------------------
// Route lookup
// ---------------------------------------------------------------------------

type PathItem = Record<string, unknown> & { parameters?: unknown[] };

interface FoundOperation {
  pathItem: PathItem;
  op: Record<string, unknown>;
  pathParams: Record<string, string>;
  methodMismatch: boolean;
}

function matchPathTemplate(template: string, rel: string): Record<string, string> | null {
  const tSegs = template.split("/").filter((s) => s !== "");
  const segs = rel.split("/").filter((s) => s !== "");
  if (tSegs.length !== segs.length) return null;
  const values: Record<string, string> = {};
  for (let i = 0; i < tSegs.length; i++) {
    const t = tSegs[i]!;
    if (t.startsWith("{") && t.endsWith("}")) {
      values[t.slice(1, -1)] = decodeURIComponent(segs[i]!);
    } else if (t !== segs[i]) return null;
  }
  return values;
}

function findOperation(
  paths: Record<string, PathItem>,
  rel: string,
  method: string,
): FoundOperation | null {
  let methodMismatch = false;
  for (const [template, pathItem] of Object.entries(paths)) {
    const values = matchPathTemplate(template, rel);
    if (values === null) continue;
    const op = pathItem[method.toLowerCase()] as Record<string, unknown> | undefined;
    if (op && typeof op === "object") {
      return { pathItem, op, pathParams: values, methodMismatch: false };
    }
    methodMismatch = true;
  }
  if (methodMismatch) return { pathItem: {}, op: {}, pathParams: {}, methodMismatch: true };
  return null;
}

// ---------------------------------------------------------------------------
// JSON Schema subset
// ---------------------------------------------------------------------------

function resolveRef(doc: Record<string, unknown>, ref: string): unknown {
  // Local refs only: "#/components/schemas/Foo".
  if (!ref.startsWith("#/")) return undefined;
  let cur: unknown = doc;
  for (const part of ref.slice(2).split("/")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  return cur;
}

function jsonTypeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v; // "string" | "boolean" | "object" | "undefined"
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Validates value against schema; returns an error message or null. */
function validateSchema(
  doc: Record<string, unknown>,
  schema: Record<string, unknown> | undefined,
  value: unknown,
  at: string,
): string | null {
  if (!schema || typeof schema !== "object") return null;
  if (typeof schema.$ref === "string") {
    return validateSchema(doc, resolveRef(doc, schema.$ref) as Record<string, unknown>, value, at);
  }

  const type = schema.type as string | string[] | undefined;
  if (type !== undefined) {
    const types = Array.isArray(type) ? type : [type];
    const vt = jsonTypeOf(value);
    const ok = types.some((t) => {
      if (t === "integer") return vt === "integer" || vt === "number" && Number.isInteger(value);
      if (t === "number") return vt === "integer" || vt === "number";
      return vt === t;
    });
    if (!ok) {
      return `${at || "value"}: expected ${types.join("|")}, but got ${vt}`;
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((e) => deepEqual(e, value))) {
      return `${at || "value"}: must be one of ${JSON.stringify(schema.enum)}`;
    }
  }
  if ("const" in schema && !deepEqual(schema.const, value)) {
    return `${at || "value"}: must equal ${JSON.stringify(schema.const)}`;
  }

  if (typeof value === "string") {
    const len = [...value].length; // Go's utf8 length; close enough for bounds
    if (typeof schema.minLength === "number" && len < schema.minLength) {
      return `${at}: must have at least ${schema.minLength} characters`;
    }
    if (typeof schema.maxLength === "number" && len > schema.maxLength) {
      return `${at}: must have at most ${schema.maxLength} characters`;
    }
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern).test(value)) return `${at}: must match pattern ${schema.pattern}`;
      } catch {
        // An invalid pattern in the document: skip, as kin-openapi would error at load.
      }
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return `${at}: must be >= ${schema.minimum}`;
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `${at}: must be <= ${schema.maximum}`;
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      return `${at}: must be > ${schema.exclusiveMinimum}`;
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      return `${at}: must be < ${schema.exclusiveMaximum}`;
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return `${at}: must have at least ${schema.minItems} items`;
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return `${at}: must have at most ${schema.maxItems} items`;
    }
    const items = schema.items as Record<string, unknown> | undefined;
    if (items) {
      for (let i = 0; i < value.length; i++) {
        const err = validateSchema(doc, items, value[i], `${at}[${i}]`);
        if (err) return err;
      }
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    if (Array.isArray(schema.required)) {
      for (const req of schema.required as string[]) {
        if (!(req in obj)) return `${at}: property ${JSON.stringify(req)} is required`;
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k in props) {
        const err = validateSchema(doc, props[k], v, at ? `${at}.${k}` : k);
        if (err) return err;
      } else if (schema.additionalProperties === false) {
        return `${at}: unexpected property ${JSON.stringify(k)}`;
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        const err = validateSchema(
          doc,
          schema.additionalProperties as Record<string, unknown>,
          v,
          at ? `${at}.${k}` : k,
        );
        if (err) return err;
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      const err = validateSchema(doc, sub as Record<string, unknown>, value, at);
      if (err) return err;
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const ok = schema.anyOf.some((sub) => validateSchema(doc, sub as Record<string, unknown>, value, at) === null);
    if (!ok) return `${at || "value"}: must match at least one schema in anyOf`;
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(
      (sub) => validateSchema(doc, sub as Record<string, unknown>, value, at) === null,
    ).length;
    if (matches !== 1) return `${at || "value"}: must match exactly one schema in oneOf (matched ${matches})`;
  }

  return null;
}

// ---------------------------------------------------------------------------
// Parameter validation
// ---------------------------------------------------------------------------

type ParamSpec = {
  name: string;
  in: string;
  required?: boolean;
  schema?: Record<string, unknown>;
};

function parseQueryScalar(schema: Record<string, unknown> | undefined, v: string): unknown {
  const type = schema?.type as string | undefined;
  if (type === "integer") {
    if (!/^[+-]?\d+$/.test(v)) throw new Error(`value ${JSON.stringify(v)} is not an integer`);
    return Number(v);
  }
  if (type === "number") {
    const n = Number(v);
    if (Number.isNaN(n)) throw new Error(`value ${JSON.stringify(v)} is not a number`);
    return n;
  }
  if (type === "boolean") {
    if (v === "true" || v === "1" || v === "t") return true;
    if (v === "false" || v === "0" || v === "f") return false;
    throw new Error(`value ${JSON.stringify(v)} is not a boolean`);
  }
  return v;
}

function validateParameter(
  doc: Record<string, unknown>,
  param: ParamSpec,
  r: Request,
  pathParams: Record<string, string>,
): string | null {
  const schema = param.schema ?? {};
  const loc = param.in;
  try {
    if (loc === "path") {
      const v = pathParams[param.name] ?? r.pathValue(param.name);
      if (v === undefined || v === "") {
        if (param.required) return `parameter ${JSON.stringify(param.name)} in path is required`;
        return null;
      }
      const parsed = parseQueryScalar(schema, v);
      return validateSchema(doc, schema, parsed, `parameter ${JSON.stringify(param.name)}`);
    }
    if (loc === "query") {
      const values = r.url.searchParams.getAll(param.name);
      if (values.length === 0) {
        if (param.required) return `parameter ${JSON.stringify(param.name)} in query is required`;
        return null;
      }
      if (schema.type === "array") {
        const items = (schema.items ?? {}) as Record<string, unknown>;
        const parsed = values.map((v) => parseQueryScalar(items, v));
        return validateSchema(doc, schema, parsed, `parameter ${JSON.stringify(param.name)}`);
      }
      const parsed = parseQueryScalar(schema, values[0]!);
      return validateSchema(doc, schema, parsed, `parameter ${JSON.stringify(param.name)}`);
    }
    if (loc === "header") {
      const v = r.header.get(param.name);
      if (v === "") {
        if (param.required) return `parameter ${JSON.stringify(param.name)} in header is required`;
        return null;
      }
      const parsed = parseQueryScalar(schema, v);
      return validateSchema(doc, schema, parsed, `parameter ${JSON.stringify(param.name)}`);
    }
    return null;
  } catch (err) {
    return `parameter ${JSON.stringify(param.name)} in ${loc} has an error: ${(err as Error).message}`;
  }
}

// ---------------------------------------------------------------------------
// The middleware
// ---------------------------------------------------------------------------

function makeValidator(doc: Record<string, unknown>): MiddlewareFunc {
  const paths = (doc.paths ?? {}) as Record<string, PathItem>;

  return (next: Handler): Handler =>
    async (w: ResponseWriter, r: Request) => {
      const pathname = r.url.pathname;
      const rel = pathname.startsWith(apiBasePath) ? pathname.slice(apiBasePath.length) : pathname;

      const found = findOperation(paths, rel || "/", r.method);
      if (!found) {
        // kin-openapi: no route in the document for this path.
        writeError(w, 404, "not_found", "no matching operation was found", null);
        return;
      }
      if (found.methodMismatch) {
        writeError(w, 405, "invalid_request", `no matching operation for ${r.method} ${rel}`, null);
        return;
      }

      // Parameters (path-level first, then the operation's).
      const allParams: ParamSpec[] = [
        ...((found.pathItem.parameters ?? []) as ParamSpec[]),
        ...((found.op.parameters ?? []) as ParamSpec[]),
      ];
      for (const param of allParams) {
        const err = validateParameter(doc, param, r, found.pathParams);
        if (err) {
          writeError(w, 400, "invalid_request", err, null);
          return;
        }
      }

      // Request body, when the operation declares one.
      const requestBody = found.op.requestBody as
        | { required?: boolean; content?: Record<string, { schema?: Record<string, unknown> }> }
        | undefined;
      if (requestBody && requestBody.content) {
        // kin-openapi validates the body only for the content types it
        // understands (JSON); an application/octet-stream body is passed
        // through untouched — JSON.parse here would 400 every raw workspace
        // file write.
        const jsonContent = requestBody.content["application/json"];
        if (jsonContent === undefined) {
          await next(w, r);
          return;
        }
        const schema = jsonContent.schema as Record<string, unknown> | undefined;
        const raw = await r.readBody();
        if (raw === "") {
          if (requestBody.required) {
            writeError(w, 400, "invalid_request", "request body is required", null);
            return;
          }
        } else {
          let body: unknown;
          try {
            body = JSON.parse(raw);
          } catch (err) {
            writeError(w, 400, "invalid_request", `request body has an error: ${(err as Error).message}`, null);
            return;
          }
          // Stash the parsed body so the operation binder does not re-read it.
          r.setParsedBody(body);
          if (schema) {
            const err = validateSchema(doc, schema, body, "body");
            if (err) {
              writeError(w, 400, "invalid_request", `request body has an error: ${err}`, null);
              return;
            }
          }
        }
      }

      await next(w, r);
    };
}
