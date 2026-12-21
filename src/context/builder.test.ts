import { describe, expect, it } from "vitest";
import * as llm from "../llm/index.js";
import { estimateTokens, newBuilder, type BuildInput, type Config, type ScratchpadEntry, type Section, type ToolWithVector } from "./builder.js";
import type { Report } from "./report.js";

// makeVec returns a unit vector of dimension n with 1.0 at position pos.
function makeVec(n: number, pos: number): number[] {
  const v = new Array<number>(n).fill(0);
  v[pos] = 1.0;
  return v;
}

// tokStr builds a string the builder counts as t tokens. It asks the estimator
// rather than multiplying by a hardcoded ratio, so recalibrating the
// bytes-per-token constant does not silently change what these tests assert.
function tokStr(t: number): string {
  let s = "x".repeat(t * 4); // 4 is an upper bound on bytes per token; trim down
  while (s.length > 0 && estimateTokens(s) > t) {
    s = s.slice(0, -1);
  }
  return s;
}

function sectionByName(rep: Report, name: string): Section | undefined {
  return rep.sections.find((s) => s.name === name);
}

describe("Builder", () => {
  it("never trims the system core", () => {
    const core = tokStr(800);
    const b = newBuilder({ budget: 1000 } satisfies Config);
    const req = b.build({ systemCore: core } satisfies BuildInput);
    expect(req.system?.startsWith(core)).toBe(true);
  });

  it("drops extras when the budget is tight", () => {
    const core = "c".repeat(3600); // 900 tokens
    const extras = "e".repeat(800); // marker string distinct from core
    const b = newBuilder({ budget: 1000, extrasBudget: 200 } satisfies Config);
    const req = b.build({ systemCore: core, systemExtras: extras } satisfies BuildInput);
    expect(req.system).not.toContain(extras);
  });

  it("includes extras when there is room", () => {
    const core = tokStr(400);
    const extras = "EXTRAS_MARKER";
    const b = newBuilder({ budget: 1000, extrasBudget: 200 } satisfies Config);
    const req = b.build({ systemCore: core, systemExtras: extras } satisfies BuildInput);
    expect(req.system).toContain(extras);
  });

  it("buildReport matches the assembled request", () => {
    const core = tokStr(400);
    const b = newBuilder({ budget: 1000, extrasBudget: 200 } satisfies Config);
    const input: BuildInput = {
      systemCore: core,
      systemExtras: "EXTRAS_MARKER",
      history: [{ Role: "user", Text: tokStr(50), ToolCalls: null, ToolResults: null }],
    };

    // buildReport must produce the exact same assembled request/usage as
    // buildWithUsage — they share one implementation.
    const [req, used] = b.buildWithUsage(input);
    const rep = b.buildReport(input);
    expect(rep.used).toBe(used);
    expect(rep.budget).toBe(1000);
    expect(rep.system).toBe(req.system);
    expect(rep.messages).toHaveLength(req.messages!.length);

    // Every priority band is represented as a section, in order.
    const wantNames = ["system-core", "tools", "self-model", "enrichment", "summary", "history", "scratchpad", "plan", "extras"];
    expect(rep.sections).toHaveLength(wantNames.length);
    for (const [i, name] of wantNames.entries()) {
      expect(rep.sections[i]?.name).toBe(name);
    }
    expect(rep.sections[0]?.included).toBe(true);
    expect(rep.sections[0]?.tokens).toBeGreaterThan(0);
    expect(sectionByName(rep, "history")?.included).toBe(true);
  });

  it("trims old history, keeps the recent message", () => {
    const core = tokStr(800); // 200 remaining
    const old: llm.Message = { Role: "user", Text: tokStr(300), ToolCalls: null, ToolResults: null };
    const recent: llm.Message = { Role: "assistant", Text: tokStr(50), ToolCalls: null, ToolResults: null };

    const b = newBuilder({ budget: 1000 } satisfies Config);
    const req = b.build({ systemCore: core, history: [old, recent] } satisfies BuildInput);

    const texts = (req.messages ?? []).map((m) => m.Text);
    expect(texts).not.toContain(old.Text);
    expect(texts).toContain(recent.Text);
  });

  it("trims oversized scratchpad entries, keeps the recent one", () => {
    const core = tokStr(800); // 200 tokens left
    const old: ScratchpadEntry = { Thought: tokStr(250), ToolName: "", ToolCallID: "", Observation: "" }; // too big
    const recent: ScratchpadEntry = { Thought: tokStr(50), ToolName: "", ToolCallID: "", Observation: "" };

    const b = newBuilder({ budget: 1000 } satisfies Config);
    const req = b.build({ systemCore: core, scratchpad: [old, recent] } satisfies BuildInput);

    const texts = (req.messages ?? []).map((m) => m.Text);
    expect(texts).not.toContain(old.Thought);
    expect(texts).toContain(recent.Thought);
  });

  it("ranks tools by query similarity up to ToolTopN", () => {
    const dim = 10;
    const tools: ToolWithVector[] = [];
    for (let i = 0; i < 10; i++) {
      tools.push({
        tool: { name: "tool" + String.fromCharCode("A".charCodeAt(0) + i), description: "desc", input_schema: {} },
        vector: makeVec(dim, i),
      });
    }
    const query = new Array<number>(dim).fill(0);
    query[0] = 1.0;
    query[1] = 1.0;

    const b = newBuilder({ budget: 10_000, toolTopN: 2 } satisfies Config);
    const req = b.build({ systemCore: "system", tools, queryVector: query } satisfies BuildInput);

    expect(req.tools).toHaveLength(2);
    const names = new Set((req.tools ?? []).map((t) => t.name));
    expect(names.has("toolA")).toBe(true);
    expect(names.has("toolB")).toBe(true);
  });

  it("exempts always-include tools from the top-N", () => {
    const dim = 7;
    const tools: ToolWithVector[] = [];
    for (let i = 0; i < 5; i++) {
      tools.push({
        tool: { name: "normal_" + String.fromCharCode("a".charCodeAt(0) + i), description: "d", input_schema: {} },
        vector: makeVec(dim, i),
      });
    }
    for (const name of ["memory_get", "memory_set"]) {
      tools.push({ tool: { name, description: "d", input_schema: {} }, vector: makeVec(dim, 5) });
    }
    const query = makeVec(dim, 0);

    const b = newBuilder({
      budget: 10_000,
      toolTopN: 2,
      alwaysTools: ["memory_get", "memory_set"],
    } satisfies Config);
    const req = b.build({ systemCore: "s", tools, queryVector: query } satisfies BuildInput);

    const names = new Set((req.tools ?? []).map((t) => t.name));
    expect(names.has("memory_get")).toBe(true);
    expect(names.has("memory_set")).toBe(true);
    let nonAlways = 0;
    for (const t of req.tools ?? []) {
      if (t.name !== "memory_get" && t.name !== "memory_set") nonAlways++;
    }
    expect(nonAlways).toBe(2);
  });

  it("renders a scratchpad tool call as assistant + user messages", () => {
    const entry: ScratchpadEntry = {
      Thought: "I need to check the weather.",
      ToolName: "get_weather",
      ToolCallID: "call_1",
      tool_args: { city: "Paris" },
      Observation: '{"temp": 20}',
    };
    const b = newBuilder({ budget: 10_000 } satisfies Config);
    const req = b.build({ systemCore: "system", scratchpad: [entry] } satisfies BuildInput);

    expect(req.messages).toHaveLength(2);
    const aMsg = req.messages![0]!;
    const uMsg = req.messages![1]!;
    expect(aMsg.Role).toBe("assistant");
    expect(aMsg.Text).toBe(entry.Thought);
    expect(aMsg.ToolCalls).toHaveLength(1);
    expect(aMsg.ToolCalls![0]!.Name).toBe("get_weather");
    expect(uMsg.Role).toBe("user");
    expect(uMsg.ToolResults).toHaveLength(1);
    expect(uMsg.ToolResults![0]!.Content).toBe(entry.Observation);
  });

  it("applies the priority order when the budget is tight", () => {
    const core = tokStr(900); // 100 left
    const smallMsg: llm.Message = { Role: "user", Text: tokStr(40), ToolCalls: null, ToolResults: null };
    const bigEntry: ScratchpadEntry = { Thought: tokStr(80), ToolName: "", ToolCallID: "", Observation: "" };
    const extras = "SHOULD_NOT_APPEAR";

    const b = newBuilder({ budget: 1000, extrasBudget: 200 } satisfies Config);
    const req = b.build({
      systemCore: core,
      systemExtras: extras,
      history: [smallMsg],
      scratchpad: [bigEntry],
    } satisfies BuildInput);

    expect(req.system).not.toContain(extras);
    const texts = (req.messages ?? []).map((m) => m.Text);
    expect(texts).toContain(smallMsg.Text);
    expect(texts).not.toContain(bigEntry.Thought);
  });

  it("surfaces enrichment when the budget allows", () => {
    const b = newBuilder({ budget: 1000 } satisfies Config);
    const req = b.build({ systemCore: tokStr(100), systemEnrichment: "RELATED_SESSION_MARKER" } satisfies BuildInput);
    expect(req.system).toContain("RELATED_SESSION_MARKER");
  });

  it("drops enrichment when the budget is tight", () => {
    const b = newBuilder({ budget: 1000 } satisfies Config);
    const req = b.build({ systemCore: tokStr(1000), systemEnrichment: "RELATED_SESSION_MARKER" } satisfies BuildInput);
    expect(req.system).not.toContain("RELATED_SESSION_MARKER");
  });

  it("caps enrichment at its limit even with ample budget", () => {
    const b = newBuilder({ budget: 100_000 } satisfies Config);
    const huge = tokStr(500);
    const req = b.build({ systemCore: tokStr(10), systemEnrichment: huge } satisfies BuildInput);
    expect(req.system).not.toContain(huge);
    expect(req.system).toContain("x");
  });

  it("includes the plan when there is room", () => {
    const b = newBuilder({ budget: 20_000 } satisfies Config);
    const req = b.build({ systemCore: tokStr(10_000), systemPlan: "PLAN_MARKER" } satisfies BuildInput);
    expect(req.system).toContain("PLAN_MARKER");
  });

  it("drops the plan rather than crowding out the scratchpad", () => {
    const b = newBuilder({ budget: 300 } satisfies Config);
    const input: BuildInput = {
      systemCore: tokStr(50),
      systemPlan: tokStr(400) + "PLAN_MARKER",
      scratchpad: [
        { ToolName: "test-tool", Observation: tokStr(50) + "SCRATCH_MARKER", Thought: "", ToolCallID: "" },
      ],
    };
    const req = b.build(input);

    let found = false;
    for (const m of req.messages ?? []) {
      for (const r of m.ToolResults ?? []) {
        if (r.Content.includes("SCRATCH_MARKER")) found = true;
      }
    }
    expect(found).toBe(true);
    expect(req.system).not.toContain("PLAN_MARKER");
  });

  it("reports the plan section", () => {
    const b = newBuilder({ budget: 10_000 } satisfies Config);
    const rep = b.buildReport({ systemCore: tokStr(1001), systemPlan: "PLAN_MARKER" } satisfies BuildInput);
    const plan = rep.sections.find((s) => s.name === "plan" && s.included);
    expect(plan).toBeDefined();
  });
});
