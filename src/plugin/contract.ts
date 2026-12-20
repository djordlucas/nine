/**
 * Port of internal/plugin/contract.go.
 *
 * A plugin is an MCP server (adr/modular_nine.md, R-PLUG.1): the wire contract is
 * MCP's — initialize → notifications/initialized → tools/list → tools/call — over
 * stdio or streamable HTTP on the plugin's Unix socket. The legacy
 * plugin.describe/plugin.call envelope was removed at P4; protocol versioning rides
 * the MCP initialize negotiation instead of a hand-stamped integer.
 */
import type { ToolDef } from "../llm/provider.js";
import { contextWithRequestID, requestIDFromContext } from "../mcp/requestid.js";

// ToolDefinition describes a single tool that a plugin exposes.
// Wire field names are the Go json tags verbatim.
export interface ToolDefinition {
  name: string;
  description: string;
  input_schema?: unknown; // json.RawMessage → parsed JSON value
  display_name?: string; // optional human-friendly label for display
}

// toLLMDef converts a ToolDefinition to the llm.ToolDef representation used
// by the agent loop and context builder (Go: ToolDefinition.ToLLMDef).
export function toLLMDef(t: ToolDefinition): ToolDef {
  return { name: t.name, description: t.description, input_schema: t.input_schema, displayName: t.display_name };
}

// ToolHandler handles a single tool call. The signal is the inbound call's
// cancellation, aborted if the daemon cancels the call (e.g. task_timeout).
export type ToolHandler = (signal: AbortSignal | undefined, args: unknown) => Promise<string> | string;

// schema is a convenience wrapper for inline JSON schema literals.
export function schema(s: string): unknown {
  // Go's Schema(s) returns json.RawMessage(s): the template text verbatim, and
  // ToolTokens counts those raw bytes. Keep the parsed object for the wire
  // (JSON.stringify re-embeds it raw) and stash the template text in a
  // non-enumerable property so token estimates match Go byte-for-byte.
  const v = JSON.parse(s);
  Object.defineProperty(v, "__rawSchema", { value: s, enumerable: false, writable: false });
  return v;
}

/** rawSchemaText returns the original template text of a schema() value, if any. */
export function rawSchemaText(v: unknown): string | null {
  if (v !== null && typeof v === "object" && "__rawSchema" in v) {
    return (v as { __rawSchema: string }).__rawSchema;
  }
  return null;
}

// RPCErr is a JSON-RPC 2.0 error a handler can return to set a code; over MCP it
// becomes an in-band isError tool result, which the client maps back to an error
// either way.
export class RPCErr extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "RPCErr";
    this.code = code;
  }

  // Go's Error() returns e.Message; Error.message does the same.
}

// errorf creates an internal error (-32603).
export function errorf(format: string, ...a: unknown[]): RPCErr {
  return new RPCErr(-32603, sprintf(format, ...a));
}

// invalidArgs creates an invalid-params error (-32602).
export function invalidArgs(format: string, ...a: unknown[]): RPCErr {
  return new RPCErr(-32602, sprintf(format, ...a));
}

// withTimeout is context.WithTimeout: the returned signal aborts when either
// the caller's signal aborts or timeoutMs elapses (whichever first).
export function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const t = AbortSignal.timeout(timeoutMs);
  const combined = signal !== undefined ? AbortSignal.any([signal, t]) : t;
  // AbortSignal.any returns a fresh signal, so the trace ID carried on the
  // caller's signal (a WeakMap entry) would be lost; Go's context.WithTimeout
  // preserves context values, so re-attach it here.
  const id = requestIDFromContext(signal);
  if (id !== "") {
    return contextWithRequestID(combined, id);
  }
  return combined;
}

// sprintf renders the Go fmt.Sprintf verbs this package uses (%s %d %q %v %w).
// Internal helper shared by the package's error construction.
export function sprintf(format: string, ...a: unknown[]): string {
  let i = 0;
  return format.replace(/%[-+0-9.]*[sdqvw]/g, (verb) => {
    const v = a[i++];
    if (verb.endsWith("q")) {
      // Go %q on a string is a double-quoted Go string literal; JSON.stringify
      // matches for the names/keys this package quotes.
      return JSON.stringify(typeof v === "string" ? v : String(v));
    }
    if (verb.endsWith("w")) {
      return v instanceof Error ? v.message : String(v);
    }
    if (verb.endsWith("d")) return String(Number(v));
    return typeof v === "string" ? v : String(v);
  });
}

// DescribeResult is what a plugin advertises: its tools, after the MCP handshake.
// The daemon fills it from tools/list; plugin authors never construct it directly
// (mcp.serve does).
export interface DescribeResult {
  tools: ToolDefinition[];
  // MaxConcurrent records the transport's limit: 0 (unbounded) for
  // unix-socket HTTP, 1 for stdio, which is serial by construction (R-PLUG.8).
  max_concurrent?: number;

  // AsyncJobs is always false now: the envelope's job methods are gone with it,
  // and MCP carries jobs in a `_meta` extension the manager does not consume yet
  // (adr/modular_nine.md §2). Job methods on a plugin fail closed.
  async_jobs?: boolean;
}

// CallRequest is the params for a plugin tool call (the MCP tools/call under the
// hood).
export interface CallRequest {
  tool: string;
  args?: unknown;
}

// CallResult is the result of a plugin tool call.
export interface CallResult {
  output: string;

  // JobID is unused while plugins do not advertise async_jobs (see
  // DescribeResult.async_jobs); it stays so a future _meta extension slots in
  // without a shape change.
  job_id?: string;
}
