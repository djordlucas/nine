import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerToolList, registerToolSearch } from "./register_search.js";
import { registerSkillTools } from "./register_skills.js";
import type { ToolWithVector } from "../context/index.js";
import type { ToolDef } from "../llm/index.js";
import { embedderFunc, type Embedder } from "../embed/embedder.js";
import { open as openStore, type Store } from "../memory/db.js";
import "../memory/skills.js";

const stores: Store[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
async function newTestStore(): Promise<Store> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-search-"));
  dirs.push(dir);
  const store = await openStore(path.join(dir, "test.db"));
  stores.push(store);
  return store;
}

// axisEmbedder maps a keyword to a one-hot axis so cosine similarity is
// deterministic: a query about "deploy" ranks the deploy item first.
function axisEmbedder(): Embedder {
  const axis = (s: string): number[] => {
    const v = [0, 0, 0];
    if (s.includes("deploy")) v[0] = 1;
    else if (s.includes("database") || s.includes("sql")) v[1] = 1;
    else v[2] = 1;
    return v;
  };
  return embedderFunc(async (_signal, text: string) => axis(text));
}

interface searchOut {
  results: Array<{ name: string; input_schema?: unknown }>;
}

describe("tool_search", () => {
  // tool_search ranks the advertised tool set against the query and returns
  // the most relevant tool with its schema, excluding the search meta-tools.
  it("ranks and returns the top tool with its schema", async () => {
    const d = new Dispatcher();
    const e = axisEmbedder();

    const defs: ToolDef[] = [
      { name: "deploy_app", description: "deploy the application", input_schema: { type: "object" } },
      { name: "run_sql", description: "run a database query", input_schema: { type: "object" } },
      { name: "tool_search", description: "search tools" },
    ];
    const withVectors = (): ToolWithVector[] =>
      defs.map((def) => ({
        tool: def,
        vector: axisOf(def.description),
      }));
    registerToolSearch(d, e, withVectors);

    const res = await d.dispatch(undefined, "tool_search", {
      query: "deploy the service",
      top_k: 1,
    });
    const out = JSON.parse(res.output) as searchOut;
    expect(out.results).toHaveLength(1);
    expect(out.results[0]!.name).toBe("deploy_app");
    expect(out.results[0]!.input_schema).toBeDefined();
    // The search meta-tool never appears in its own results.
    expect(res.output).not.toContain("tool_search");
  });

  // tool_search requires a non-empty query and a nil embedder registers
  // nothing.
  it("guards: empty query, nil embedder", async () => {
    const d = new Dispatcher();
    registerToolSearch(d, axisEmbedder(), () => []);
    await expect(d.dispatch(undefined, "tool_search", { query: "" })).rejects.toThrow();

    const dNil = new Dispatcher();
    registerToolSearch(dNil, null, () => []);
    await expect(d.dispatch(undefined, "tool_search", { query: "x" })).resolves.toBeTruthy();
    await expect(dNil.dispatch(undefined, "tool_search", { query: "x" })).rejects.toThrow();
  });
});

function axisOf(s: string): number[] {
  if (s.includes("deploy")) return [1, 0, 0];
  if (s.includes("database") || s.includes("sql")) return [0, 1, 0];
  return [0, 0, 1];
}

interface listOut {
  count: number;
  tools: Array<{ name: string; description: string; input_schema?: unknown }>;
}

// tool_list enumerates the whole advertised set — no query, nothing pruned —
// sorted by name, with schemas omitted unless asked for.
describe("tool_list", () => {
  it("enumerates everything, sorted, schemas on demand", async () => {
    const d = new Dispatcher();
    const defs: ToolDef[] = [
      { name: "run_sql", description: "run a database query", input_schema: { type: "object" } },
      { name: "deploy_app", description: "deploy the application", input_schema: { type: "object" } },
      { name: "tool_search", description: "search tools", input_schema: { type: "object" } },
    ];
    registerToolList(d, () => defs.map((tool) => ({ tool })));

    // No arguments at all is a valid "list everything".
    const res = await d.dispatch(undefined, "tool_list", undefined);
    const out = JSON.parse(res.output) as listOut;
    expect(out.count).toBe(defs.length);
    expect(out.tools).toHaveLength(defs.length);
    // Sorted by name, and the meta-tools are listed too — unlike
    // tool_search, this is a complete enumeration of what the loop can call.
    expect(out.tools.map((t) => t.name)).toEqual(["deploy_app", "run_sql", "tool_search"]);
    expect(out.tools[0]!.description).toBe("deploy the application");
    expect(out.tools[0]!.input_schema).toBeUndefined(); // omitted by default

    const withSchemas = await d.dispatch(undefined, "tool_list", { include_schemas: true });
    const out2 = JSON.parse(withSchemas.output) as listOut;
    expect(out2.tools.length).toBeGreaterThan(0);
    expect(out2.tools[0]!.input_schema).toBeDefined();
  });

  it("needs no embedder, but a nil getTools registers nothing", async () => {
    const d = new Dispatcher();
    registerToolList(d, () => []);
    const res = await d.dispatch(undefined, "tool_list", {});
    expect(res.output).toContain('"count":0');

    const dNil = new Dispatcher();
    registerToolList(dNil, null);
    await expect(dNil.dispatch(undefined, "tool_list", {})).rejects.toThrow();
  });
});

// skill_search ranks the skills namespace against the query and returns
// names with descriptions; it is only registered when an embedder is present.
describe("skill_search", () => {
  it("ranks skills, and is absent without an embedder", async () => {
    const store = await newTestStore();
    const d = new Dispatcher();
    const e = axisEmbedder();
    registerSkillTools(d, store, e, null);

    await d.dispatch(undefined, "skill_write", {
      name: "deploy",
      description: "how to deploy the app",
      content: "x",
    });
    await d.dispatch(undefined, "skill_write", {
      name: "dbtips",
      description: "database and sql tips",
      content: "y",
    });

    const res = await d.dispatch(undefined, "skill_search", {
      query: "deploy to prod",
      top_k: 1,
    });
    expect(res.output).toContain("deploy");
    expect(res.output).toContain("how to deploy the app");

    // Without an embedder, skill_search is not registered.
    const dNil = new Dispatcher();
    registerSkillTools(dNil, await newTestStore(), null, null);
    await expect(dNil.dispatch(undefined, "skill_search", { query: "x" })).rejects.toThrow();
  });
});
