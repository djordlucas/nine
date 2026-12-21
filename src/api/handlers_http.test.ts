import { describe, expect, it } from "vitest";
import { decodeErr, doReq, startTestServer } from "./helpers.test.js";

// Port of internal/api/handlers_http_test.go: these drive the real router
// rather than calling handler methods directly, because routing, path
// parameter extraction and body/query binding are all derived from
// openapi.yaml. No daemon is running, so an operation that reaches the socket
// answers 503 — that makes 503 the marker for "parsing and routing succeeded".

const noRateLimit = { rate_limit: { enabled: false, requests_per_minute: 60, burst_size: 10, excluded_paths: null } };

describe("query parameters replace request bodies", () => {
  it("rejects malformed values with the API's own 400 envelope", async () => {
    const base = await startTestServer({}, noRateLimit);
    const cases: Array<[string, string, string]> = [
      ["context verbose", "GET", "/api/v1/conversations/abc/context?verbose=maybe"],
      ["delete force", "DELETE", "/api/v1/conversations/abc?force=perhaps"],
      ["notifications all", "GET", "/api/v1/notifications?all=sometimes"],
      ["limit not an integer", "GET", "/api/v1/conversations?limit=abc"],
      ["limit above the maximum", "GET", "/api/v1/conversations?limit=99999"],
      ["limit below the minimum", "GET", "/api/v1/conversations?limit=0"],
      ["negative offset", "GET", "/api/v1/conversations?offset=-1"],
    ];
    for (const [name, method, target] of cases) {
      const w = await doReq(base, method, target);
      expect(w.status, name).toBe(400);
      expect(decodeErr(w).error.code, name).toBe("invalid_request");
    }
  });

  it("reads the query, not a GET/DELETE body", async () => {
    const base = await startTestServer({}, noRateLimit);
    const cases: Array<[string, string, string, string]> = [
      ["context", "GET", "/api/v1/conversations/abc/context?verbose=bogus", `{"verbose": true}`],
      ["delete", "DELETE", "/api/v1/conversations/abc?force=bogus", `{"force": true}`],
      ["notifications", "GET", "/api/v1/notifications?all=bogus", `{"all": true}`],
    ];
    for (const [name, method, target, body] of cases) {
      const w = await doReq(base, method, target, body);
      expect(w.status, name).toBe(400);
    }
  });

  it("ignores a malformed body when the query is valid", async () => {
    const base = await startTestServer({}, noRateLimit);
    const w = await doReq(base, "GET", "/api/v1/conversations/abc/context?verbose=true", `{ this is not json`);
    expect(w.status).toBe(503);
  });
});

describe("pagination", () => {
  it("is validated before the daemon is dialled, on every list endpoint", async () => {
    const base = await startTestServer({}, noRateLimit);
    for (const target of [
      "/api/v1/conversations",
      "/api/v1/goals",
      "/api/v1/workflows",
      "/api/v1/tools",
      "/api/v1/plugins",
      "/api/v1/notifications",
    ]) {
      const bad = await doReq(base, "GET", `${target}?limit=99999`);
      expect(bad.status, target).toBe(400);
      // A valid limit must get past validation and reach the socket.
      const ok = await doReq(base, "GET", `${target}?limit=10`);
      expect(ok.status, target).toBe(503);
    }
  });

  it("accepts the maximum limit", async () => {
    const base = await startTestServer();
    const w = await doReq(base, "GET", "/api/v1/conversations?limit=1000");
    expect(w.status).toBe(503);
  });
});

describe("documentation and specification endpoints", () => {
  it("lists real docs topics", async () => {
    const base = await startTestServer();
    const w = await doReq(base, "GET", "/api/v1/docs");
    expect(w.status).toBe(200);
    const resp = w.json() as { topics: string[] };
    expect(resp.topics.length).toBeGreaterThanOrEqual(10);
    expect(resp.topics).toContain("api");
  });

  it("returns real docs content", async () => {
    const base = await startTestServer();
    const w = await doReq(base, "GET", "/api/v1/docs/api");
    expect(w.status).toBe(200);
    const resp = w.json() as { topic: string; content: string };
    expect(resp.content).not.toContain("would appear here");
    expect(resp.content.startsWith("# HTTP API")).toBe(true);
  });

  it("404s an unknown docs topic", async () => {
    const base = await startTestServer();
    const w = await doReq(base, "GET", "/api/v1/docs/nope");
    expect(w.status).toBe(404);
  });

  it("lists real spec topics", async () => {
    const base = await startTestServer();
    const w = await doReq(base, "GET", "/api/v1/spec");
    const resp = w.json() as { topics: string[] };
    expect(resp.topics.length).toBeGreaterThanOrEqual(5);
  });

  it("returns a real contract by short name", async () => {
    const base = await startTestServer();
    const w = await doReq(base, "GET", "/api/v1/spec/api");
    expect(w.status).toBe(200);
    const resp = w.json() as { content: string };
    expect(resp.content).toContain("API-HTTP-");
  });
});
