import { describe, expect, it } from "vitest";
import { decodeErr, doReq, startTestServer } from "./helpers.test.js";

// Port of internal/api/validate_test.go: constraints the document states that
// no handler code re-asserts — each would have reached a handler before the
// validator was in the chain.
describe("spec-driven request validation", () => {
  it("rejects a wrong body type", async () => {
    const base = await startTestServer();
    const w = await doReq(base, "POST", "/api/v1/conversations/abc/messages", `{"text": 123}`);
    expect(w.status).toBe(400);
    expect(decodeErr(w).error.code).toBe("invalid_request");
  });

  it("rejects a missing required body field", async () => {
    const base = await startTestServer();
    const w = await doReq(base, "POST", "/api/v1/conversations/abc/messages", `{}`);
    expect(w.status).toBe(400);
  });

  it("rejects an attach with no agent_id", async () => {
    const base = await startTestServer();
    const w = await doReq(base, "POST", "/api/v1/sessions/attach", `{}`);
    expect(w.status).toBe(400);
  });

  it("enforces the declared page bounds", async () => {
    const base = await startTestServer();
    for (const target of [
      "/api/v1/conversations?limit=5000",
      "/api/v1/conversations?limit=0",
      "/api/v1/conversations?offset=-5",
    ]) {
      const w = await doReq(base, "GET", target);
      expect(w.status, target).toBe(400);
    }
  });

  it("answers an undeclared path with a 404 envelope, not plain text", async () => {
    const base = await startTestServer();
    const w = await doReq(base, "GET", "/api/v1/not-an-operation");
    expect(w.status).toBe(404);
    expect(w.headers["content-type"]).toContain("application/json");
    expect(decodeErr(w).error.code).toBe("not_found");
  });

  it("does not cover the document routes", async () => {
    const base = await startTestServer();
    for (const target of ["/api/v1/openapi.yaml", "/api/v1/openapi.json", "/api/v1/openapi/"]) {
      const w = await doReq(base, "GET", target);
      expect(w.status, target).toBe(200);
    }
  });

  it("does not enforce the document's optional auth", async () => {
    const base = await startTestServer();
    const w = await doReq(base, "GET", "/api/v1/docs");
    expect(w.status).toBe(200);
  });

  it("still enforces auth when a token is configured", async () => {
    const token = "correct-horse-battery-staple";
    const base = await startTestServer({}, { auth_token: token });

    const call = (header?: string) =>
      doReq(base, "GET", "/api/v1/conversations", undefined, header ? { Authorization: header } : {});

    expect((await call()).status).toBe(401);
    expect((await call("Bearer wrong")).status).toBe(401);
    // With the right token the request gets past auth and validation and
    // reaches the daemon, which is not running here.
    expect((await call(`Bearer ${token}`)).status).toBe(503);
  });

  it("does not let stripped security open endpoints", async () => {
    const base = await startTestServer({}, { auth_token: "secret" });
    // /docs needs no daemon, so without auth it would answer 200 if the
    // stripped requirements had made it public.
    const w = await doReq(base, "GET", "/api/v1/docs");
    expect(w.status).toBe(401);
  });
});
