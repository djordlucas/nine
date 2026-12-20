import { randomBytes } from "node:crypto";

// HeaderRequestID carries a per-call trace ID from the daemon to a plugin for
// log correlation, as an HTTP header on the socket transport. It is not part of
// the MCP wire protocol — reply↔request correlation is already per JSON-RPC id;
// this is purely for grepping one ID across daemon and plugin logs once calls
// run concurrently.
export const HeaderRequestID = "X-Nine-Request-ID";

// Go carries the trace ID as a context value; context.Context maps to
// AbortSignal here, so the ID rides on the signal object in a WeakMap.
const requestIDs = new WeakMap<AbortSignal, string>();

/** contextWithRequestID returns a signal carrying id as the call's trace ID. */
export function contextWithRequestID(signal: AbortSignal | undefined, id: string): AbortSignal {
  const s = signal ?? new AbortController().signal;
  requestIDs.set(s, id);
  return s;
}

/** requestIDFromContext returns the trace ID on the signal, or "" if none is set. */
export function requestIDFromContext(signal: AbortSignal | undefined): string {
  if (!signal) return "";
  return requestIDs.get(signal) ?? "";
}

/** newRequestID returns a short random hex trace ID. */
export function newRequestID(): string {
  try {
    return randomBytes(8).toString("hex");
  } catch {
    return "unknown";
  }
}
