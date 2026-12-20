// Ported from internal/api/auth_session.go — browser sessions.
//
// Browser sessions (spec/contracts/api.md API-HTTP-2a).
//
// A browser cannot put an Authorization header on a WebSocket, so the web UI
// exchanges the API token once for a cookie. The cookie holds a random session
// id, never the token: a leaked cookie dies with its session, and the token
// stays where the operator put it. Sessions live in this process's memory, so a
// restart of the API server signs every browser out.
//
// Module-cycle note: server.ts imports this file, so nothing here may use
// server.ts's bindings at module-eval time — only inside function/class bodies.
import { randomBytes } from "node:crypto";
import { timingSafeEqual } from "node:crypto";

import { errorBody, type ErrorResponse } from "./strict.js";
import {
  Context,
  peerAddr,
  writeJSONResponse,
  type Request,
  type ResponseWriter,
  type Server,
  type StrictHandlerFunc,
} from "./server.js";

// sessionCookieName is the cookie POST /auth/session sets.
const sessionCookieName = "nine_session";

// csrfHeader carries a cookie session's CSRF token on writes. A cross-site
// page can make a browser send the cookie only if SameSite fails it; it can
// never read the token, so a write carrying it came from the UI.
const csrfHeader = "X-Nine-CSRF";

// sessionIdle is how long an unused session lives.
const sessionIdleMs = 7 * 24 * 60 * 60 * 1000; // sessionIdle = 7 * 24 * time.Hour

// maxSessions caps the store: past it the least recently used session goes.
// Logins are rate limited, so this bounds memory rather than a real workload.
const maxSessions = 1000;

// authSessionPath mirrors apiBasePath + "/auth/session" (server.ts). It is a
// literal because this module evaluates before server.ts's consts.
export const authSessionPath = "/api/v1/auth/session";

export interface browserSession {
  csrf: string;
  seen: Date;
}

/**
 * SessionStore holds the signed-in browser sessions. The Go original guards
 * the map with a sync.Mutex; the methods here are synchronous, so the
 * single-threaded event loop makes each critical section atomic without a
 * lock.
 */
export interface SessionStore {
  create(): [id: string, csrf: string];
  lookup(id: string): [sess: browserSession | null, ok: boolean];
  remove(id: string): void;
}

class sessionStore implements SessionStore {
  private m = new Map<string, browserSession>();
  now: () => Date = () => new Date();

  // create starts a session and returns its id and CSRF token.
  create(): [string, string] {
    if (this.m.size >= maxSessions) {
      let oldest = "";
      let at = new Date(0);
      for (const [k, v] of this.m) {
        if (oldest === "" || v.seen.getTime() < at.getTime()) {
          oldest = k;
          at = v.seen;
        }
      }
      this.m.delete(oldest);
    }
    const id = randomHex(32);
    const csrf = randomHex(32);
    this.m.set(id, { csrf, seen: this.now() });
    return [id, csrf];
  }

  // lookup returns a live session and marks it used. An expired one is removed.
  lookup(id: string): [browserSession | null, boolean] {
    if (id === "") return [null, false];
    const s = this.m.get(id);
    if (!s) return [null, false];
    if (this.now().getTime() - s.seen.getTime() > sessionIdleMs) {
      this.m.delete(id);
      return [null, false];
    }
    s.seen = this.now();
    return [s, true];
  }

  remove(id: string): void {
    this.m.delete(id);
  }
}

export function newSessionStore(): SessionStore {
  return new sessionStore();
}

function randomHex(n: number): string {
  // crypto/rand.Read never fails.
  return randomBytes(n).toString("hex");
}

/** sessionFromRequest returns the request's cookie session, if it has a live one. */
export function sessionFromRequest(s: Server, r: Request): [browserSession | null, boolean] {
  const c = r.cookie(sessionCookieName);
  if (!c) return [null, false];
  return s.sessions.lookup(c.value);
}

/**
 * validBearer reports whether the request carries the configured token or a
 * live scoped worker token (adr/agent-processes.md Q5): the operator's
 * [api].auth_token, else a daemon-minted short-lived token validated against
 * the registry over the daemon socket.
 */
export async function validBearer(s: Server, r: Request): Promise<boolean> {
  const prefix = "Bearer ";
  const h = r.header.get("Authorization");
  if (h.length < prefix.length || !equalFold(h.slice(0, prefix.length), prefix)) {
    return false;
  }
  const tok = h.slice(prefix.length);
  if (s.config.auth_token !== "" && constantTimeEqual(tok, s.config.auth_token)) {
    return true;
  }
  return validWorkerToken(s, tok);
}

/** constantTimeEqual is crypto/subtle.ConstantTimeCompare (lengths must match first). */
function constantTimeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** validWorkerToken asks the daemon whether tok is a live scoped worker token. */
async function validWorkerToken(s: Server, tok: string): Promise<boolean> {
  let cl;
  try {
    cl = await s.getDaemonClient();
  } catch {
    return false;
  }
  try {
    await cl.validateWorkerToken(tok);
    return true;
  } catch {
    return false;
  } finally {
    cl.close();
  }
}

/** bearerTokenKey is the request-context key the auth middleware stashes the accepted bearer token under, for endpoints that forward it to the daemon. */
export class bearerTokenKey {}

/** bearerTokenFrom returns the bearer token accepted for this request. The handler files pass the ctx the router handed them — server.ts's Context at runtime (typed AbortSignal | undefined in their signatures) — so accept both shapes. */
export function bearerTokenFrom(ctx: Context | AbortSignal | undefined): string {
  if (ctx instanceof Context) {
    return (ctx.value(bearerTokenKey) as string | undefined) ?? "";
  }
  return "";
}

/** strings.EqualFold for ASCII header tokens. */
function equalFold(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca === cb) continue;
    if (ca >= 65 && ca <= 90 && ca + 32 === cb) continue;
    if (cb >= 65 && cb <= 90 && cb + 32 === ca) continue;
    return false;
  }
  return true;
}

/**
 * sameOrigin reports whether a browser request came from a page this server
 * served. Browsers always send Origin on a WebSocket handshake and on a
 * cross-origin write, so a cookie request without one is refused too.
 */
export function sameOrigin(r: Request): boolean {
  const o = r.header.get("Origin");
  if (o === "") return false;
  let u: URL;
  try {
    u = new URL(o);
  } catch {
    return false;
  }
  return equalFold(u.host, r.host);
}

/** safeMethod reports a method that changes nothing, which needs no CSRF token. */
export function safeMethod(m: string): boolean {
  return m === "GET" || m === "HEAD" || m === "OPTIONS";
}

/**
 * isWebSocketUpgrade reports a WebSocket handshake. It is a GET, but it opens a
 * channel that sends turns, so it is checked as a write.
 */
export function isWebSocketUpgrade(r: Request): boolean {
  return equalFold(r.header.get("Upgrade"), "websocket");
}

/**
 * checkCookieRequest applies the rules a cookie-authenticated request must
 * meet beyond carrying a live session: a write or a WebSocket handshake comes
 * from this server's own origin, and a write carries the session's CSRF token.
 * It returns the reason for a refusal, or "".
 */
export function checkCookieRequest(r: Request, sess: browserSession): string {
  const upgrade = isWebSocketUpgrade(r);
  if (safeMethod(r.method) && !upgrade) {
    return "";
  }
  if (!sameOrigin(r)) {
    return "a cookie-authenticated write must come from this server's origin";
  }
  if (upgrade) {
    return "";
  }
  if (!constantTimeEqual(r.header.get(csrfHeader), sess.csrf)) {
    return "missing or invalid " + csrfHeader + " header";
  }
  return "";
}

/**
 * secureRequest reports whether the browser reached us over HTTPS, directly or
 * through a trusted proxy, which decides the cookie's Secure flag.
 */
export function secureRequest(s: Server, r: Request): boolean {
  if (r.tls) return true;
  const peer = peerAddr(r);
  return peer !== null && s.trustsProxy(peer) && equalFold(r.header.get("X-Forwarded-Proto"), "https");
}

/** sessionCookie serialises the session cookie exactly as Go's http.Cookie.String() does. */
export function sessionCookie(s: Server, r: Request, value: string, maxAge: number): string {
  let b = `${sessionCookieName}=${value}`;
  b += "; Path=/";
  if (maxAge > 0) b += `; Max-Age=${maxAge}`;
  else if (maxAge < 0) b += "; Max-Age=0";
  b += "; HttpOnly";
  // Secure is set conditionally via secureRequest(r).
  if (secureRequest(s, r)) b += "; Secure";
  b += "; SameSite=Strict";
  return b;
}

// ---------------------------------------------------------------------------
// The strict-handler plumbing: carry the *http.Request into the handlers that
// need it (the session operations read and set cookies, which the typed
// request objects do not expose).
// ---------------------------------------------------------------------------

/** requestKey carries the Request into the strict handlers that need it. */
export class requestKey {}

export function withHTTPRequest(f: StrictHandlerFunc, _operationID: string): StrictHandlerFunc {
  return (ctx, w, r, req) => f(ctx.withValue(requestKey, r), w, r, req);
}

export function httpRequest(ctx: Context): Request {
  return ctx.value(requestKey) as Request;
}

// ---------------------------------------------------------------------------
// The auth/session operations. Hand-written stand-ins for the generated
// request/response object types; each response object exposes visit(w), the
// convention the document-driven router in server.ts uses to write responses.
// ---------------------------------------------------------------------------

export interface GetAuthSessionRequestObject {}

export interface CreateAuthSessionRequest {
  token: string;
}

export interface CreateAuthSessionRequestObject {
  body?: CreateAuthSessionRequest;
}

export interface DeleteAuthSessionRequestObject {}

/** AuthSessionResponse is apigen.AuthSessionResponse (wire fields verbatim). */
export interface AuthSessionResponse {
  /** auth_required: the server has an auth_token; without one every request is accepted */
  auth_required: boolean;
  /** authenticated: this request carries a valid session cookie or bearer token */
  authenticated: boolean;
  /** csrf_token: sent as X-Nine-CSRF on cookie-authenticated writes; present only for a cookie session */
  csrf_token?: string;
}

/** GetAuthSession200JSONResponse marshals itself flat, like the generated type. */
export class GetAuthSession200JSONResponse {
  auth_required: boolean;
  authenticated: boolean;
  csrf_token?: string;

  constructor(init: AuthSessionResponse) {
    this.auth_required = init.auth_required;
    this.authenticated = init.authenticated;
    if (init.csrf_token !== undefined) this.csrf_token = init.csrf_token;
  }

  visit(w: ResponseWriter): void {
    writeJSONResponse(w, 200, this);
  }
}

export interface CreateAuthSession200ResponseHeaders {
  SetCookie?: string;
}

export class CreateAuthSession200JSONResponse {
  body: AuthSessionResponse;
  headers: CreateAuthSession200ResponseHeaders;

  constructor(init: { body: AuthSessionResponse; headers: CreateAuthSession200ResponseHeaders }) {
    this.body = init.body;
    this.headers = init.headers;
  }

  visit(w: ResponseWriter): void {
    const headers: Record<string, string> = {};
    if (this.headers.SetCookie !== undefined) headers["Set-Cookie"] = this.headers.SetCookie;
    writeJSONResponse(w, 200, this.body, headers);
  }
}

/** CreateAuthSession401JSONResponse wraps UnauthorizedJSONResponse (= ErrorResponse), so it marshals flat as {"error": {...}}. */
export class CreateAuthSession401JSONResponse {
  error: ErrorResponse["error"];

  constructor(er: ErrorResponse) {
    this.error = er.error;
  }

  visit(w: ResponseWriter): void {
    writeJSONResponse(w, 401, this);
  }
}

export interface DeleteAuthSession204ResponseHeaders {
  SetCookie?: string;
}

export class DeleteAuthSession204Response {
  headers: DeleteAuthSession204ResponseHeaders;

  constructor(init: { headers: DeleteAuthSession204ResponseHeaders }) {
    this.headers = init.headers;
  }

  visit(w: ResponseWriter): void {
    if (this.headers.SetCookie !== undefined) w.header.set("Set-Cookie", this.headers.SetCookie);
    w.writeHeader(204);
    w.end();
  }
}

export type GetAuthSessionResponseObject = GetAuthSession200JSONResponse;
export type CreateAuthSessionResponseObject =
  | CreateAuthSession200JSONResponse
  | CreateAuthSession401JSONResponse;
export type DeleteAuthSessionResponseObject = DeleteAuthSession204Response;

/**
 * GetAuthSession reports whether a token is required and whether this request
 * is signed in. The Go handler is synchronous; this one awaits validBearer
 * because validating a scoped worker token needs a daemon round-trip (async
 * in Node) — the router awaits operation handlers, so the wire shape is
 * unchanged.
 */
export async function getAuthSession(
  s: Server,
  ctx: Context,
  _req: GetAuthSessionRequestObject,
): Promise<GetAuthSessionResponseObject> {
  const r = httpRequest(ctx);
  const authRequired = s.config.auth_token !== "";
  if (!authRequired) {
    return new GetAuthSession200JSONResponse({ auth_required: false, authenticated: true });
  }
  const [sess, ok] = sessionFromRequest(s, r);
  if (ok) {
    return new GetAuthSession200JSONResponse({
      auth_required: true,
      authenticated: true,
      csrf_token: sess!.csrf,
    });
  }
  const authenticated = await validBearer(s, r);
  return new GetAuthSession200JSONResponse({ auth_required: true, authenticated });
}

/** CreateAuthSession exchanges the API token for a session cookie. */
export function createAuthSession(
  s: Server,
  ctx: Context,
  req: CreateAuthSessionRequestObject,
): CreateAuthSessionResponseObject {
  if (s.config.auth_token === "") {
    return new CreateAuthSession200JSONResponse({
      body: { auth_required: false, authenticated: true },
      headers: {},
    });
  }
  if (
    !req.body ||
    !constantTimeEqual(req.body.token, s.config.auth_token)
  ) {
    return new CreateAuthSession401JSONResponse(errorBody("unauthorized", "invalid token", null));
  }
  const [id, csrf] = s.sessions.create();
  const cookie = sessionCookie(s, httpRequest(ctx), id, Math.trunc(sessionIdleMs / 1000));
  return new CreateAuthSession200JSONResponse({
    body: { auth_required: true, authenticated: true, csrf_token: csrf },
    headers: { SetCookie: cookie },
  });
}

/** DeleteAuthSession ends the request's session, if any, and expires its cookie. */
export function deleteAuthSession(
  s: Server,
  ctx: Context,
  _req: DeleteAuthSessionRequestObject,
): DeleteAuthSessionResponseObject {
  const r = httpRequest(ctx);
  const c = r.cookie(sessionCookieName);
  if (c) {
    s.sessions.remove(c.value);
  }
  const cookie = sessionCookie(s, r, "", -1);
  return new DeleteAuthSession204Response({ headers: { SetCookie: cookie } });
}
