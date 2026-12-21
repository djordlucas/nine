import { describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { Promotions, newPromotions, PromoteSearch, PromoteCall, type PromotionEvent } from "./promotions.js";
import { registerDeferredToolSearch } from "./register_search.js";
import { newLoop, type Config, type Hooks, type ToolOutcome } from "./loop.js";
import { newQueue, providerFunc, PriorityConversation, type Request, type Response } from "../llm/index.js";
import { newBuilder, type ToolWithVector } from "../context/index.js";
import { ExpositionDeferred } from "../context/deferred.js";

function noUsage() {
  return { inputTokens: 0, outputTokens: 0 };
}
function finalResp(text: string): Response {
  return { text, toolCalls: null, stopReason: "end_turn", thinkingUsed: false, usage: noUsage() };
}
function toolCallResp(id: string, name: string, args: unknown): Response {
  return { toolCalls: [{ ID: id, Name: name, input: args }], stopReason: "tool_use", text: "", thinkingUsed: false, usage: noUsage() };
}

describe("Promotions", () => {
  it("demotes the least recently used on Fit", async () => {
    const p = newPromotions();
    await p.promote(["a", "b"], PromoteSearch);
    await p.promote(["c"], PromoteCall);
    await p.called("a"); // b is now the least recently used
    const cost = (name: string): [number, boolean] => [100, name !== "gone"];

    await p.fit(200, cost);
    expect(await p.names()).toEqual(["a", "c"]);

    const want: PromotionEvent[] = [
      { name: "a", reason: PromoteSearch, promoted: true },
      { name: "b", reason: PromoteSearch, promoted: true },
      { name: "c", reason: PromoteCall, promoted: true },
      { name: "b", reason: "", promoted: false },
    ];
    expect(await p.drain()).toEqual(want);
    expect(await p.drain()).toEqual([]); // a second Drain is empty

    // Promoting an already promoted tool records no event and keeps its place.
    await p.promote(["c"], PromoteSearch);
    expect(await p.names()).toEqual(["a", "c"]);
    expect(await p.drain()).toEqual([]);
  });

  it("drops tools the catalog lost", async () => {
    const p = newPromotions();
    await p.promote(["gone", "kept"], PromoteSearch);
    await p.drain();
    await p.fit(1000, (name: string) => [10, name !== "gone"]);
    expect(await p.names()).toEqual(["kept"]);
    expect(await p.drain()).toEqual([{ name: "gone", reason: "", promoted: false }]);
  });
});

// catalogTools is a catalog with toolkits, for the deferred tool_search.
function catalogTools(): ToolWithVector[] {
  const tool = (name: string, kit: string, desc: string): ToolWithVector => ({
    tool: { name, description: desc, input_schema: { type: "object" } },
    toolkit: kit,
  });
  return [
    tool("read_file", "workspace", "Read a file from the workspace."),
    tool("trash_list", "workspace", "List the files in the trash."),
    tool("restore_file", "workspace", "Restore a deleted file from the trash to where it was."),
    tool("job_wait", "jobs", "Wait for a background job to finish."),
    tool("tool_search", "catalog", "Load tools."),
  ];
}

interface searchOut {
  results: Array<{ name: string; input_schema?: unknown }>;
  not_found: string[];
}

async function deferredSearch(args: unknown): Promise<{ out: searchOut; p: Promotions }> {
  const d = new Dispatcher();
  const p = newPromotions();
  // No embedder: the deferred tool_search is the load path and must not need
  // one.
  registerDeferredToolSearch(d, null, catalogTools, p);
  const res = await d.dispatch(undefined, "tool_search", args);
  return { out: JSON.parse(res.output) as searchOut, p };
}

describe("deferred tool_search", () => {
  it("loads by name and by toolkit", async () => {
    const { out, p } = await deferredSearch({
      names: ["restore_file", "jobs", "nope", "tool_search"],
    });
    expect(out.results.map((r) => r.name)).toEqual(["restore_file", "job_wait"]);
    expect(out.results[0]!.input_schema).toBeDefined(); // a loaded tool comes with its schema
    expect(out.not_found).toEqual(["nope"]);
    expect(await p.names()).toEqual(["restore_file", "job_wait"]);
  });

  it("ranks a query without an embedder", async () => {
    const { out, p } = await deferredSearch({ query: "get back a deleted file", top_k: 1 });
    expect(out.results.map((r) => r.name)).toEqual(["restore_file"]);
    expect(await p.names()).toEqual(["restore_file"]);
  });

  it("requires names or a query", async () => {
    const d = new Dispatcher();
    registerDeferredToolSearch(d, null, catalogTools, newPromotions());
    await expect(d.dispatch(undefined, "tool_search", {})).rejects.toThrow();
  });
});

// bigCatalog is larger than the small-catalog threshold, so a deferred loop
// indexes the tools it does not keep resident.
function bigCatalog(): ToolWithVector[] {
  const pad = "x".repeat(4000);
  const tool = (name: string, kit: string, schema: unknown): ToolWithVector => ({
    tool: { name, description: name + " " + pad, input_schema: schema },
    toolkit: kit,
  });
  return [
    tool("echo", "misc", { type: "object" }),
    tool("restore_file", "workspace", {
      type: "object",
      required: ["path"],
      properties: { path: { type: "string" } },
    }),
    tool("job_wait", "jobs", { type: "object" }),
  ];
}

// recordingProvider answers from responses in order and records the tool
// names each request advertised.
function recordingProvider(responses: Response[]) {
  const requests: string[][] = [];
  const provider = providerFunc((_signal, req: Request) => {
    requests.push((req.tools ?? []).map((t) => t.name));
    const resp = responses.shift();
    if (resp === undefined) return Promise.resolve(finalResp("done"));
    return Promise.resolve(resp);
  });
  return { provider, requests };
}

function deferredLoop(
  provider: ReturnType<typeof providerFunc>,
  d: Dispatcher,
  p: Promotions,
  budget: number,
) {
  return newLoop(
    {
      systemCore: "You are a test agent.",
      priority: PriorityConversation,
      tools: bigCatalog(),
      promotions: p,
      promotedBudget: budget,
    } as Config,
    newBuilder({
      budget: 100_000,
      exposition: ExpositionDeferred,
      resident: ["echo"],
    }),
    newQueue(provider, 1),
    d,
  );
}

describe("deferred loop", () => {
  // A call to an indexed tool that fails returns the tool's schema and
  // promotes it, so the next request advertises it (call-to-load).
  it("promotes on a failed call to an indexed tool", async () => {
    const rec = recordingProvider([
      toolCallResp("c1", "restore_file", { file: "plan.md" }),
      toolCallResp("c2", "restore_file", { path: "plan.md" }),
    ]);
    const d = new Dispatcher();
    d.injectHandler("restore_file", (_signal, args) => {
      if (!JSON.stringify(args).includes('"path"')) {
        throw new Error("path is required");
      }
      return "restored";
    });
    const p = newPromotions();
    const loop = deferredLoop(rec.provider, d, p, 0);
    const promoted: string[] = [];
    const observations: string[] = [];
    await loop.setHooks({
      onToolPromoted: (name: string, reason: string) => promoted.push(name + ":" + reason),
      onToolEnd: (_n: string, _dn: string, _b: string, _in: unknown, out: ToolOutcome) => {
        observations.push(out.output);
      },
    } as Hooks);
    await loop.run(undefined, "restore plan.md");

    expect(rec.requests[0]!.includes("restore_file")).toBe(false);
    expect(rec.requests[1]!.includes("restore_file")).toBe(true);
    expect(observations[0]).toContain('"required":["path"]');
    expect(promoted).toEqual(["restore_file:call"]);
  });

  // A call to a toolkit's name, which the index prints as "jobs: job_wait",
  // loads the toolkit's tools instead of only failing.
  it("loads a toolkit on a toolkit-name call", async () => {
    const rec = recordingProvider([toolCallResp("c1", "jobs", {})]);
    const p = newPromotions();
    const loop = deferredLoop(rec.provider, new Dispatcher(), p, 0);
    const observations: string[] = [];
    await loop.setHooks({
      onToolEnd: (_n: string, _dn: string, _b: string, _in: unknown, out: ToolOutcome) => {
        observations.push(out.output);
      },
    } as Hooks);
    await loop.run(undefined, "wait for the job");

    expect(rec.requests[1]!.includes("job_wait")).toBe(true);
    expect(observations[0]).toContain("job_wait");
  });

  // A call to "<toolkit>:<tool>" or "<toolkit>/<tool>", the index line read
  // as one name, runs the tool.
  it("runs a qualified name", async () => {
    for (const name of ["workspace:restore_file", "mcp/workspace/restore_file"]) {
      const rec = recordingProvider([toolCallResp("c1", name, { path: "plan.md" })]);
      const d = new Dispatcher();
      let ran = false;
      d.injectHandler("restore_file", () => {
        ran = true;
        return "restored";
      });
      await deferredLoop(rec.provider, d, newPromotions(), 0).run(undefined, "restore plan.md");
      expect(ran, name).toBe(true);
    }
  });

  // A promoted tool stays across turns; past the budget, the least recently
  // used is demoted before the next turn's first request, never mid-turn.
  it("promotions stick and demote between turns", async () => {
    const rec = recordingProvider([]);
    const p = newPromotions();
    const loop = deferredLoop(rec.provider, new Dispatcher(), p, 1500);
    await p.promote(["restore_file"], PromoteSearch);

    await loop.run(undefined, "one");
    expect(rec.requests[0]!.includes("restore_file")).toBe(true);

    // Two promoted tools of ~1,170 tokens each exceed 1,500: the one used
    // least recently goes before the next turn.
    await p.promote(["job_wait"], PromoteSearch);
    const demoted: string[] = [];
    await loop.setHooks({
      onToolDemoted: (name: string) => demoted.push(name),
    } as Hooks);
    await loop.run(undefined, "two");
    expect(demoted).toEqual(["restore_file"]);

    const last = rec.requests[rec.requests.length - 1]!;
    expect(last.includes("restore_file")).toBe(false);
    expect(last.includes("job_wait")).toBe(true);
    // A demoted tool must return to the index.
    expect(loop.lastToolIndex()!.includes("restore_file")).toBe(true);
  });
});
