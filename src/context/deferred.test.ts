import { describe, expect, it } from "vitest";
import * as llm from "../llm/index.js";
import { estimateTokens, newBuilder, toolTokens, type BuildInput, type Config, type ToolWithVector } from "./builder.js";
import {
  DefaultHybridPicks,
  ExpositionDeferred,
  ExpositionHybrid,
  IndexHeading,
} from "./deferred.js";

// tokStr builds a string the builder counts as t tokens (see builder.test.ts).
function tokStr(t: number): string {
  let s = "x".repeat(t * 4);
  while (s.length > 0 && estimateTokens(s) > t) {
    s = s.slice(0, -1);
  }
  return s;
}

// sizedTool returns a tool whose description makes it cost about t tokens.
function sizedTool(name: string, kit: string, t: number): ToolWithVector {
  return {
    tool: { name, description: tokStr(t), input_schema: { type: "object" } },
    toolkit: kit,
  };
}

function toolNames(defs: llm.ToolDef[] | undefined): string[] {
  return (defs ?? []).map((d) => d.name);
}

// largeCatalog is bigger than SmallCatalogTokens, so a deferred loop indexes it.
function largeCatalog(): ToolWithVector[] {
  return [
    sizedTool("read_file", "workspace", 400),
    sizedTool("restore_file", "workspace", 400),
    sizedTool("trash_list", "workspace", 400),
    sizedTool("tool_search", "catalog", 100),
    sizedTool("tool_list", "catalog", 100),
    sizedTool("memory_get", "memory", 400),
    sizedTool("job_wait", "jobs", 400),
    sizedTool("fixture__mcp_echo", "mcp/fixture", 400),
    sizedTool("process_list", "processes", 400),
  ];
}

function deferredBuilder(resident: string[] = []) {
  return newBuilder({
    budget: 100_000,
    exposition: ExpositionDeferred,
    resident,
  } satisfies Config);
}

// withVectors gives each named tool a unit vector along its own axis.
function withVectors(tools: ToolWithVector[], axes: Record<string, number>): ToolWithVector[] {
  return tools.map((t) => {
    const v = new Array<number>(4).fill(0);
    const a = axes[t.tool.name];
    if (a !== undefined) v[a] = 1;
    else v[3] = 0.1;
    return { ...t, vector: v };
  });
}

describe("deferred exposition", () => {
  it("advertises resident, then promoted, then indexes the rest", () => {
    const tools = largeCatalog();
    tools[7]!.gloss = "echo text back";
    const b = deferredBuilder(["tool_search", "memory_get", "read_file"]);
    const [req, , exp] = b.buildForCall({
      systemCore: "core",
      tools,
      promoted: ["trash_list", "restore_file", "not_in_catalog"],
    } satisfies BuildInput);

    // Resident in catalog order, then promoted in promotion order; a promoted
    // name the catalog no longer has is skipped.
    expect(toolNames(req.tools)).toEqual(["read_file", "tool_search", "memory_get", "trash_list", "restore_file"]);
    expect(exp.indexed).toEqual(["tool_list", "job_wait", "fixture__mcp_echo", "process_list"]);

    const wantIndex =
      IndexHeading + "\n" +
      "Call any of these by name. Load the full schema first with\n" +
      "tool_search(names=[...]) if you are unsure of the arguments.\n\n" +
      "catalog: tool_list\n" +
      "jobs: job_wait\n" +
      "mcp/fixture: fixture__mcp_echo (echo text back)\n" +
      "processes: process_list";
    expect(req.system?.startsWith("core\n\n" + wantIndex)).toBe(true);
    expect(exp.indexTokens).toBe(estimateTokens(wantIndex));
  });

  it("advertises a small catalog whole, with no index", () => {
    const tools = [
      sizedTool("read_file", "workspace", 300),
      sizedTool("tool_search", "catalog", 100),
      sizedTool("tool_list", "catalog", 100),
      sizedTool("memory_get", "memory", 300),
    ];
    const [req, , exp] = deferredBuilder(["read_file"]).buildForCall({ systemCore: "core", tools } satisfies BuildInput);
    expect(toolNames(req.tools)).toEqual(["read_file", "memory_get"]);
    expect(exp.indexed).toBeUndefined();
    expect(req.system).not.toContain(IndexHeading);
  });

  it("counts the index in the tools section", () => {
    const b = deferredBuilder(["read_file"]);
    const rep = b.buildReport({ systemCore: "core", tools: largeCatalog() } satisfies BuildInput);
    const tools = rep.sections.find((s) => s.name === "tools");
    const readFile = toolTokens(largeCatalog()[0]!.tool);
    expect(tools?.tokens).toBeGreaterThan(readFile);
    expect(tools?.detail).toContain("in the index");
  });
});

describe("hybrid exposition", () => {
  it("picks advertise the best-ranked of the rest", () => {
    const tools = withVectors(largeCatalog(), { job_wait: 0, process_list: 1, read_file: 0, tool_list: 0 });
    const b = newBuilder({
      budget: 100_000,
      exposition: ExpositionHybrid,
      resident: ["read_file"],
      picks: 2,
    } satisfies Config);
    const [req, , exp] = b.buildForCall({
      systemCore: "core",
      tools,
      promoted: ["trash_list"],
      queryVector: [1, 0.5, 0, 0],
    } satisfies BuildInput);
    // read_file is resident and tool_list a catalog tool, so neither is picked
    // although both rank first; the picks follow resident and promoted.
    expect(toolNames(req.tools)).toEqual(["read_file", "trash_list", "job_wait", "process_list"]);
    expect(exp.picked).toEqual(["job_wait", "process_list"]);
    expect(exp.indexed).not.toContain("job_wait");
    expect(exp.indexed).toContain("tool_list");
  });

  it("also ranks picks on the latest results", () => {
    const tools = withVectors(largeCatalog(), { job_wait: 0, process_list: 1, restore_file: 2 });
    const b = newBuilder({
      budget: 100_000,
      exposition: ExpositionHybrid,
      picks: 2,
    } satisfies Config);
    const [, , exp] = b.buildForCall({
      systemCore: "core",
      tools,
      queryVector: [1, 0.2, 0, 0],
      resultVector: [0, 0, 1, 0],
    } satisfies BuildInput);
    expect(exp.picked).toEqual(["restore_file", "job_wait"]);
  });

  it("defaults the pick count", () => {
    const tools = withVectors(largeCatalog(), { job_wait: 0, process_list: 0, memory_get: 0, restore_file: 0 });
    const b = newBuilder({
      budget: 100_000,
      exposition: ExpositionHybrid,
      resident: ["read_file"],
    } satisfies Config);
    const [, , exp] = b.buildForCall({
      systemCore: "core",
      tools,
      queryVector: [1, 0, 0, 0],
    } satisfies BuildInput);
    expect(exp.picked).toHaveLength(DefaultHybridPicks);
  });

  it("has no picks in plain deferred, and hybrid without a query behaves the same", () => {
    const tools = withVectors(largeCatalog(), { job_wait: 0 });
    const cases: Array<[string, string, number, number[] | undefined]> = [
      ["deferred ignores picks", ExpositionDeferred, 3, [1, 0, 0, 0]],
      ["hybrid, no embedder", ExpositionHybrid, 3, undefined],
    ];
    for (const [name, mode, picks, query] of cases) {
      const b = newBuilder({
        budget: 100_000,
        exposition: mode,
        resident: ["read_file"],
        picks,
      } satisfies Config);
      const [base] = deferredBuilder(["read_file"]).buildForCall({ systemCore: "core", tools } satisfies BuildInput);
      const [req, , exp] = b.buildForCall({ systemCore: "core", tools, queryVector: query } satisfies BuildInput);
      expect(exp.picked, name).toBeUndefined();
      expect(toolNames(req.tools), name).toEqual(toolNames(base.tools));
      expect(req.system, name).toBe(base.system);
    }
  });
});

describe("ranked exposition", () => {
  it("ignores promoted and indexes nothing", () => {
    const b = newBuilder({ budget: 100_000 } satisfies Config);
    const [req, , exp] = b.buildForCall({
      systemCore: "core",
      tools: largeCatalog(),
      promoted: ["job_wait"],
    } satisfies BuildInput);
    expect(exp.indexed).toBeUndefined();
    expect(req.system).not.toContain(IndexHeading);
    expect(req.tools).toHaveLength(largeCatalog().length);
  });
});
