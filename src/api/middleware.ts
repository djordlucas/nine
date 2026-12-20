// Ported from internal/api/middleware.go — HTTP middleware: authentication,
// CORS, logging, panic recovery and rate limiting. These wrap the router
// rather than being part of it.
//
// Go methods on *Server are exported here as functions taking the server as
// their first argument (the pattern of src/runtime); server.ts calls them
// directly, so no prototype assignment happens in this file.
import {
  excludedPaths,
  getCORSOrigins,
  rateLimitEnabled,
  requestsPerMinute,
} from "../config/index.js";
import { value as logsafeValue } from "../logsafe/logsafe.js";
import { log } from "../util/logger.js";
import {
  checkCookieRequest,
  sessionFromRequest,
  validBearer,
  bearerTokenKey,
  authSessionPath,
} from "./auth_session.js";
import type { Handler, Request, ResponseWriter, Server } from "./server.js";
import { writeError } from "./server.js";

/**
 * authMiddleware handles authentication: the bearer token, or a browser
 * session's cookie (auth_session.ts). The session operations themselves are
 * open, since signing in is how a browser gets a cookie.
 */
export function authMiddleware(s: Server, next: Handler): Handler {
  return async (w, r) => {
    // Skip auth if no token is configured
    if (s.config.auth_token === "" || r.url.pathname === authSessionPath) {
      await next(w, r);
      return;
    }

    if (r.header.get("Authorization") === "") {
      const [sess, ok] = sessionFromRequest(s, r);
      if (!ok || !sess) {
        writeError(w, 401, "unauthorized", "missing authorization header", null);
        return;
      }
      const reason = checkCookieRequest(r, sess);
      if (reason !== "") {
        writeError(w, 403, "forbidden", reason, null);
        return;
      }
      await next(w, r);
      return;
    }

    // Check for Bearer token
    const authHeader = r.header.get("Authorization");
    const bearerPrefix = "Bearer ";
    if (
      authHeader.length < bearerPrefix.length ||
      !equalFold(authHeader.slice(0, bearerPrefix.length), bearerPrefix)
    ) {
      writeError(w, 401, "unauthorized", "invalid authorization header format", null);
      return;
    }

    // Constant-time comparison to prevent timing attacks
    if (!(await validBearer(s, r))) {
      writeError(w, 401, "unauthorized", "invalid token", null);
      return;
    }

    // Stash the accepted bearer token so token-scoped endpoints (e.g.
    // /llm/complete, adr/agent-processes.md P2) can forward it to the daemon.
    await next(w, r.withContext(r.context().withValue(bearerTokenKey, authHeader.slice(bearerPrefix.length))));
  };
}

/** strings.EqualFold for ASCII (header tokens are ASCII). */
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

/** corsMiddleware handles CORS. */
export function corsMiddleware(s: Server, next: Handler): Handler {
  return (w, r) => {
    const origins = getCORSOrigins(s.config);

    // Set CORS headers
    w.header.set("Access-Control-Allow-Origin", origins.join(", "));
    w.header.set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    w.header.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    w.header.set("Access-Control-Max-Age", "86400");

    // Handle preflight requests
    if (r.method === "OPTIONS") {
      w.writeHeader(204);
      w.end();
      return;
    }

    void next(w, r);
  };
}

/** loggingMiddleware logs requests. */
export function loggingMiddleware(_s: Server, next: Handler): Handler {
  return async (w, r) => {
    const start = Date.now();

    // The ResponseWriter captures the status code (Go's responseWriter
    // wrapper); statusCode starts at 200 like the Go zero-value default.
    await next(w, r);

    const durationMs = Date.now() - start;
    // Every request-derived value goes through logsafe.value, which strips
    // the control characters a forged log line needs.
    log.info("API request",
      "method", logsafeValue(r.method),
      "path", logsafeValue(r.url.pathname),
      "status", w.statusCode,
      "duration_ms", durationMs,
      "remote_addr", logsafeValue(r.remoteAddr),
      "user_agent", logsafeValue(r.userAgent()));
  };
}

/** recoveryMiddleware recovers from panics. */
export function recoveryMiddleware(_s: Server, next: Handler): Handler {
  return async (w, r) => {
    try {
      await next(w, r);
    } catch (err) {
      // The path is sanitised by logsafe.value, as in the logging middleware.
      log.error("panic in API handler", "err", err, "path", logsafeValue(r.url.pathname));
      writeError(w, 500, "server_error", `internal server error: ${err instanceof Error ? err.message : String(err)}`, null);
    }
  };
}

/** rateLimitMiddleware implements rate limiting. */
export function rateLimitMiddleware(s: Server, next: Handler): Handler {
  if (!rateLimitEnabled(s.config)) {
    return next;
  }

  return (w, r) => {
    // Skip rate limiting for excluded paths
    for (const path of excludedPaths(s.config)) {
      if (r.url.pathname === path) {
        void next(w, r);
        return;
      }
    }

    const limiter = s.limiterFor(s.clientIP(r));

    // Check rate limit
    if (!limiter.allow()) {
      w.header.set("Retry-After", String(limiter.retryAfterSeconds()));
      writeError(w, 429, "too_many_requests", "rate limit exceeded", {
        retry_after: limiter.retryAfterSeconds(),
      });
      return;
    }

    // Add rate limit headers
    w.header.set("X-RateLimit-Limit", String(requestsPerMinute(s.config)));
    w.header.set("X-RateLimit-Remaining", String(limiter.remaining()));
    w.header.set("X-RateLimit-Reset", String(limiter.resetSeconds()));

    void next(w, r);
  };
}
