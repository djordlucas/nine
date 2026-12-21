import { describe, expect, it } from "vitest";
import { RateLimiter, Request, ResponseWriter, Server, type Config } from "./server.js";
import { baseConfig, captureWriter, makeRequest } from "./helpers.test.js";
import { authMiddleware, corsMiddleware, rateLimitMiddleware, recoveryMiddleware } from "./middleware.js";
import type { APIConfig } from "../config/index.js";
import type { Handler } from "./server.js";

// Port of internal/api/server_test.go (rate limiter and middleware parts).
function okHandler(): Handler {
  return (w) => {
    w.writeHeader(200);
    w.end();
  };
}

function newServer(cfg: APIConfig): Server {
  return new Server({
    apiConfig: cfg,
    socketPath: "/nonexistent/nine-api-test.sock",
    version: "test",
    startTime: new Date(),
    webUI: "v2",
  } as Config);
}

describe("rate limiter", () => {
  it("allows the burst then denies", () => {
    const rl = new RateLimiter(60, 10);
    for (let i = 0; i < 10; i++) {
      expect(rl.allow(), `request ${i + 1}`).toBe(true);
    }
    expect(rl.allow()).toBe(false);
  });

  it("replenishes tokens over time", async () => {
    const rl = new RateLimiter(600, 5);
    for (let i = 0; i < 5; i++) rl.allow();
    expect(rl.allow()).toBe(false);

    // Wait for tokens to replenish (at least 100ms for 1 token at 600/min).
    await new Promise((r) => setTimeout(r, 150));
    expect(rl.allow()).toBe(true);
  });

  it("reports remaining", () => {
    const rl = new RateLimiter(60, 10);
    expect(rl.remaining()).toBe(10);
    rl.allow();
    expect(rl.remaining()).toBe(9);
  });

  it("reports a positive retry_after once exhausted", () => {
    const rl = new RateLimiter(60, 5);
    for (let i = 0; i < 5; i++) rl.allow();
    expect(rl.retryAfterSeconds()).toBeGreaterThan(0);
  });

  it("reports the reset window", () => {
    const rl = new RateLimiter(60, 10);
    expect(rl.resetSeconds()).toBe(60);
  });
});

describe("auth middleware", () => {
  it("passes through when no token is configured", async () => {
    const s = newServer(baseConfig({ auth_token: "" }));
    const wrapped = authMiddleware(s, okHandler());
    const { w } = captureWriter();
    await wrapped(w, makeRequest("GET", "/test"));
    expect(w.statusCode).toBe(200);
  });

  it("accepts the valid token", async () => {
    const s = newServer(baseConfig({ auth_token: "valid-token-123" }));
    const wrapped = authMiddleware(s, okHandler());
    const { w } = captureWriter();
    await wrapped(w, makeRequest("GET", "/test", { Authorization: "Bearer valid-token-123" }));
    expect(w.statusCode).toBe(200);
  });

  it("rejects an invalid token with the error envelope", async () => {
    const s = newServer(baseConfig({ auth_token: "valid-token-123" }));
    const wrapped = authMiddleware(s, okHandler());
    const { w, body } = captureWriter();
    await wrapped(w, makeRequest("GET", "/test", { Authorization: "Bearer invalid-token" }));
    expect(w.statusCode).toBe(401);
    expect((JSON.parse(body()) as { error: { code: string } }).error.code).toBe("unauthorized");
  });

  it("rejects a missing authorization header", async () => {
    const s = newServer(baseConfig({ auth_token: "valid-token-123" }));
    const wrapped = authMiddleware(s, okHandler());
    const { w } = captureWriter();
    await wrapped(w, makeRequest("GET", "/test"));
    expect(w.statusCode).toBe(401);
  });
});

describe("CORS middleware", () => {
  it("sets allow-origin from the configured list", async () => {
    const s = newServer(baseConfig({ cors_origins: ["http://localhost:3000", "http://example.com"] }));
    const wrapped = corsMiddleware(s, okHandler());
    const { w } = captureWriter();
    await wrapped(w, makeRequest("GET", "/test", { Origin: "http://localhost:3000" }));

    expect(w.header.get("Access-Control-Allow-Origin")).toBe("http://localhost:3000, http://example.com");
    expect(w.header.get("Access-Control-Allow-Methods")).not.toBe("");
    expect(w.header.get("Access-Control-Allow-Headers")).not.toBe("");
  });

  it("answers preflight with 204", async () => {
    const s = newServer(baseConfig({ cors_origins: ["http://localhost:3000"] }));
    const wrapped = corsMiddleware(s, okHandler());
    const { w } = captureWriter();
    await wrapped(w, makeRequest("OPTIONS", "/test", { Origin: "http://localhost:3000" }));
    expect(w.statusCode).toBe(204);
  });
});

describe("recovery middleware", () => {
  it("turns a thrown error into a 500 envelope", async () => {
    const s = newServer(baseConfig());
    const wrapped = recoveryMiddleware(s, () => {
      throw new Error("test panic");
    });
    const { w, body } = captureWriter();
    await wrapped(w, makeRequest("GET", "/test"));
    expect(w.statusCode).toBe(500);
    expect((JSON.parse(body()) as { error: { code: string } }).error.code).toBe("server_error");
  });
});

describe("rate limit middleware", () => {
  it("is a pass-through when disabled", async () => {
    const s = newServer(baseConfig({ rate_limit: { enabled: false, requests_per_minute: 60, burst_size: 10, excluded_paths: [] } }));
    const wrapped = rateLimitMiddleware(s, okHandler());
    for (let i = 0; i < 10; i++) {
      const { w } = captureWriter();
      await wrapped(w, makeRequest("GET", "/test"));
      expect(w.statusCode, `request ${i + 1}`).toBe(200);
    }
  });
});

// Port of internal/api/server_test.go's clientIP tests: rate limiting is keyed
// on clientIP, so a spoofed forwarding header must not mint fresh buckets.
describe("client IP resolution", () => {
  it("ignores forwarding headers from an untrusted peer", () => {
    const s = newServer(baseConfig({ trusted_proxies: [] }));
    const r = makeRequest("GET", "/test", { "X-Forwarded-For": "203.0.113.195", "X-Real-IP": "203.0.113.50" }, "192.168.1.1:12345");
    expect(s.clientIP(r)).toBe("192.168.1.1");
  });

  it("keys spoofed requests to one bucket", () => {
    const s = newServer(baseConfig({ trusted_proxies: [] }));
    const seen = new Set<string>();
    for (const spoof of ["1.1.1.1", "2.2.2.2", "3.3.3.3"]) {
      const r = makeRequest("GET", "/test", { "X-Forwarded-For": spoof }, "192.168.1.1:12345");
      seen.add(s.clientIP(r));
    }
    expect(seen.size).toBe(1);
  });

  it("trusts the forwarded header from a configured proxy", () => {
    const s = newServer(baseConfig({ trusted_proxies: ["192.168.1.0/24"] }));
    const r = makeRequest("GET", "/test", { "X-Forwarded-For": "203.0.113.195" }, "192.168.1.1:12345");
    expect(s.clientIP(r)).toBe("203.0.113.195");
  });

  it("walks a chain to the last untrusted hop", () => {
    const s = newServer(baseConfig({ trusted_proxies: ["192.168.1.1", "10.0.0.0/8"] }));
    const r = makeRequest("GET", "/test", { "X-Forwarded-For": "1.2.3.4, 203.0.113.195, 10.0.0.7" }, "192.168.1.1:12345");
    expect(s.clientIP(r)).toBe("203.0.113.195");
  });

  it("falls back to X-Real-IP from a trusted proxy", () => {
    const s = newServer(baseConfig({ trusted_proxies: ["192.168.1.1"] }));
    const r = makeRequest("GET", "/test", { "X-Real-IP": "203.0.113.50" }, "192.168.1.1:12345");
    expect(s.clientIP(r)).toBe("203.0.113.50");
  });

  it("uses the peer when a trusted proxy forwards nothing", () => {
    const s = newServer(baseConfig({ trusted_proxies: ["192.168.1.1"] }));
    const r = makeRequest("GET", "/test", {}, "192.168.1.1:12345");
    expect(s.clientIP(r)).toBe("192.168.1.1");
  });

  it("uses RemoteAddr directly", () => {
    const s = newServer(baseConfig({ trusted_proxies: [] }));
    const r = makeRequest("GET", "/test", {}, "203.0.113.1:12345");
    expect(s.clientIP(r)).toBe("203.0.113.1");
  });
});
