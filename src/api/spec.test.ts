import { parse as parseYAML } from "yaml";
import { describe, expect, it } from "vitest";
import { doReq, startTestServer } from "./helpers.test.js";
import { loadOpenAPIDoc, specYAML } from "./spec.js";

// Port of internal/api/spec_test.go.
describe("the served OpenAPI document", () => {
  it("serves as YAML", async () => {
    const base = await startTestServer();
    const w = await doReq(base, "GET", "/api/v1/openapi.yaml");
    expect(w.status).toBe(200);
    expect(w.headers["content-type"]).toBe("application/yaml");

    const doc = parseYAML(w.text, { maxAliasCount: 10000 }) as Record<string, unknown>;
    expect(doc["openapi"]).toBe("3.1.0");
  });

  it("serves as JSON", async () => {
    const base = await startTestServer();
    const w = await doReq(base, "GET", "/api/v1/openapi.json");
    expect(w.status).toBe(200);

    const doc = JSON.parse(w.text) as Record<string, unknown>;
    expect(doc["openapi"]).toBe("3.1.0");
  });

  it("has a browser page that points at the document route", async () => {
    const base = await startTestServer();
    const w = await doReq(base, "GET", "/api/v1/openapi/");
    expect(w.status).toBe(200);
    expect(w.text).toContain(`data-url="/api/v1/openapi.json"`);
  });

  it("does not shadow the docs endpoint", async () => {
    const base = await startTestServer();
    const w = await doReq(base, "GET", "/api/v1/docs");
    expect(w.status).toBe(200);
    const resp = w.json() as { topics: string[] };
    expect(resp.topics.length).toBeGreaterThan(0);
  });
});

describe("document / router agreement", () => {
  it("declares exactly the expected operation count", () => {
    const doc = parseYAML(Buffer.from(specYAML()).toString("utf8"), { maxAliasCount: 10000 }) as {
      paths: Record<string, Record<string, unknown>>;
    };
    let declared = 0;
    for (const [path, ops] of Object.entries(doc.paths)) {
      for (const method of Object.keys(ops)) {
        if (method.startsWith("x-")) continue; // vendor extensions, not operations
        declared++;
        void path;
      }
    }
    // 97 + 5 wasm-tools verbs (adr/wasm-agent-tools.md §6) + the agent grants
    // action (§2d), the three loop verbs (§2), loop authoring (§2's language
    // half), and the process patch (§2b) and the goal patch; update deliberately.
    expect(declared).toBe(107);
  });

  it("loads as a valid document", () => {
    const doc = loadOpenAPIDoc();
    expect(doc["openapi"]).toBe("3.1.0");
  });
});
