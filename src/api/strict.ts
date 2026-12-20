// Ported from internal/api/strict.go — the plumbing shared by the operation
// handlers: how a daemon error becomes a status code, how paging arrives as
// typed optional parameters, and how the router reports a request it could
// not bind.
//
// The apigen types referenced here (ErrorResponse, StrictServerInterface, …)
// are hand-written minimal versions, inline, because the generated module is
// not ported. The `var _ apigen.StrictServerInterface = (*Server)(nil)`
// compile-time assertion cannot exist without the generated interface; the
// operation dispatch in server.ts calls Server[operationId] instead.
import { ConflictPrefix } from "../protocol/index.js";
import { writeError, type Request, type ResponseWriter } from "./server.js";

// ---------------------------------------------------------------------------
// Hand-written stand-ins for the generated error envelope types.
// Wire field names are the Go json tags verbatim.
// ---------------------------------------------------------------------------

export type ErrorDetailsCode = string;

export const ErrorDetailsCodeConflict: ErrorDetailsCode = "conflict";
export const ErrorDetailsCodeForbidden: ErrorDetailsCode = "forbidden";
export const ErrorDetailsCodeInvalidRequest: ErrorDetailsCode = "invalid_request";
export const ErrorDetailsCodeNotFound: ErrorDetailsCode = "not_found";
export const ErrorDetailsCodeNotImplemented: ErrorDetailsCode = "not_implemented";
export const ErrorDetailsCodeServerError: ErrorDetailsCode = "server_error";
export const ErrorDetailsCodeServiceUnavailable: ErrorDetailsCode = "service_unavailable";
export const ErrorDetailsCodeTimeout: ErrorDetailsCode = "timeout";
export const ErrorDetailsCodeTooManyRequests: ErrorDetailsCode = "too_many_requests";
export const ErrorDetailsCodeUnauthorized: ErrorDetailsCode = "unauthorized";

/** ErrorDetails is apigen.ErrorDetails (field order = Go struct order). */
export interface ErrorDetails {
  /** Stable, machine-readable error code */
  code: ErrorDetailsCode;
  details?: Record<string, unknown>;
  message: string;
}

/** ErrorResponse: the error shape every failing request returns. */
export interface ErrorResponse {
  /** What went wrong: a stable code, a human-readable message, and any structured context. */
  error: ErrorDetails;
}

// errNotFound classifies a daemon reply as a missing resource.
//
// The wire protocol returns errors as strings, so this matches on text. That is
// fragile — a reword upstream turns a 404 into a 500 — and the durable fix is
// sentinel errors in internal/protocol. Until then the matching lives in one
// place instead of being repeated at every call site.
export function errNotFound(err: unknown): boolean {
  return err instanceof Error && err.message.includes("not found");
}

/** errorBody builds the standard error payload. */
export function errorBody(
  code: string,
  message: string,
  details: Record<string, unknown> | null,
): ErrorResponse {
  const body: ErrorResponse = {
    error: {
      code: code as ErrorDetailsCode,
      message,
    },
  };
  if (details && Object.keys(details).length > 0) {
    body.error.details = details;
  }
  return body;
}

// errConflict classifies a daemon reply that refused a request because of the
// target's state. Unlike errNotFound it matches a prefix the daemon sets on
// purpose (protocol.ConflictPrefix), so a reworded message cannot move it.
export function errConflict(err: unknown): boolean {
  return err instanceof Error && err.message.includes(ConflictPrefix);
}

// page turns the optional limit/offset into validated bounds.
//
// The router parses the types and the request validator enforces the range
// the document declares, so neither a non-integer nor an out-of-range value
// normally reaches here. These checks stay as the backstop that makes
// validate.ts's fail-open safe: if the embedded document could not be loaded,
// validation is skipped and this is what still holds the bound.
export function page(limit: number | undefined, offset: number | undefined): [pageParams, Error | null] {
  const p: pageParams = { limit: DefaultPageLimit, offset: 0 };

  if (limit !== undefined) {
    if (limit < 1) return [p, new Error(`limit must be at least 1, got ${limit}`)];
    if (limit > MaxPageLimit) return [p, new Error(`limit must be at most ${MaxPageLimit}, got ${limit}`)];
    p.limit = limit;
  }

  if (offset !== undefined) {
    if (offset < 0) return [p, new Error(`offset must not be negative, got ${offset}`)];
    p.offset = offset;
  }

  return [p, null];
}

// derefBool reads an optional flag, absent meaning false.
export function derefBool(v: boolean | undefined): boolean {
  return v === true;
}

// requestBindingError renders a failure from the router — an unparseable query
// parameter, a malformed JSON body — in the API's own error shape. Without it
// those failures return net/http's plain-text default, so a client parsing
// errors would hit a body it cannot decode.
export function requestBindingError(w: ResponseWriter, _r: Request, err: Error): void {
  writeError(w, 400, "invalid_request", err.message, null);
}

// pageParams and the pagination bounds live in params.go; re-exported here so
// strict.go's page() and the handlers share one definition.
import { DefaultPageLimit, MaxPageLimit, type pageParams } from "./params.js";
export { DefaultPageLimit, MaxPageLimit, type pageParams };
