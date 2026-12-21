import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { newManager, type Manager } from "../plugin/manager.js";
import { newDispatcher } from "../agent/dispatcher.js";
import { newBuilder } from "../context/builder.js";
import { newLoop } from "../agent/loop.js";
import { PriorityConversation, providerFunc, type Provider, type Request, type Response } from "../llm/provider.js";
import { newQueue } from "../llm/queue.js";
import { AgentBuilder, planMentionRiskyTool, type AgentBuilderConfig, type LoopConfig } from "./builder.js";
import { newSupervisor } from "./supervisor.js";
import { OrchestratorRole } from "./roles.js";
import { finalResp } from "./harness.test.js";
import "./index.js";

// Port of internal/runtime/builder_test.go.

// finalProvider answers with a fixed text.
function finalProvider(answer: string): Provider {
  return providerFunc((_signal: AbortSignal | undefined, _req: Request) => Promise.resolve(finalResp(answer)));
}

// minimalLoopConfig returns a LoopConfig with no plugins. The Go tests rely on
// the struct zero value for the fields a config omits; the TS interface has no
// zero value, so every field is spelled out.
function minimalLoopConfig(systemPrompt: string): LoopConfig {
  return {
    mgr: newManager(""),
    embedder: null,
    memory: null,
    contextBudget: 100_000,
    contextMode: "",
    maxTokens: 0,
    systemPrompt,
    assembler: null,
    relatedSessions: false,
    surfaceMemories: false,
    maxToolOutputTokens: 0,
    maxJobsPerConversation: 0,
    maxJobsTotal: 0,
    jobWaiters: null,
    workspace: null,
    workspaceRoot: "",
    toolExposition: "",
    residentTools: null,
    promotedBudget: 0,
    hybridPicks: 0,
    toolTopN: 0,
  };
}

// minimalFactory builds an AgentBuilder with a fixed-answer provider and no
// plugins.
function minimalFactory(answer: string): AgentBuilder {
  return newAgentBuilderWith(minimalLoopConfig("test"), finalProvider(answer));
}

function newAgentBuilderWith(loop: LoopConfig, queue: Provider): AgentBuilder {
  const cfg: AgentBuilderConfig = {
    loop,
    initialQueue: newQueue(queue, 1),
    notifAdd: null,
    notifyUser: null,
    requestCapability: null,
    capabilities: null,
    sup: newSupervisor(8),
    taskTimeoutSeconds: 0,
    hitl: null,
    approvalTools: [],
    gateSubAgents: false,
    defaultLeafRole: "",
    maxDelegationDepth: 0,
    planApproval: "",
    planMode: "",
    wasmRunnerBin: "",
    wasmAgentModule: "",
    workerMaxMemoryMB: 0,
  };
  return new AgentBuilder(cfg);
}

// LoopConfig can be constructed independently and reused across multiple
// AgentBuilderConfigs.
describe("AgentBuilder", () => {
  it("LoopConfig separate from factory config", async () => {
    const queue = newQueue(finalProvider("ok"), 1);
    const sup = newSupervisor(8);

    const lc = minimalLoopConfig("shared system prompt");

    // Two factories share the same LoopConfig value.
    const f1 = newAgentBuilderWith(lc, finalProvider("ok"));
    const f2 = newAgentBuilderWith(lc, finalProvider("ok"));

    // Both build independent loops.
    expect(await f1.Build("a1", false)).not.toBeNull();
    expect(await f2.Build("a2", false)).not.toBeNull();
    void queue;
    void sup;
  });

  // Build produces a loop that can complete a turn.
  it("Build returns a usable loop", async () => {
    const answer = "factory loop answer";
    const factory = minimalFactory(answer);

    const loop = await factory.Build("agent-1", false);
    expect(loop).not.toBeNull();

    const result = await loop.run(undefined, "say hello");
    expect(result).toBe(answer);
  });

  // UpdateQueue affects loops built after the swap.
  it("UpdateQueue propagates", async () => {
    const factory = newAgentBuilderWith(minimalLoopConfig("test"), finalProvider("first"));

    const loop1 = await factory.Build("a1", false);
    const r1 = await loop1.run(undefined, "ping");
    expect(r1).toBe("first");

    factory.updateQueue(newQueue(finalProvider("second"), 1));

    const loop2 = await factory.Build("a2", false);
    const r2 = await loop2.run(undefined, "ping");
    expect(r2).toBe("second");
  });

  // The sub-agent list starts empty.
  it("sub-agents initially empty", () => {
    const factory = minimalFactory("done");
    expect(factory.subAgents().length).toBe(0);
  });

  // SystemPrompt and ContextBudget from LoopConfig are reflected in the built
  // loop (indirectly via a turn).
  it("LoopConfig fields reach the loop", async () => {
    const factory = newAgentBuilderWith(minimalLoopConfig("you are a test agent"), finalProvider("ok"));

    const loop = await factory.Build("agent-x", false);
    await loop.run(undefined, "hello");
  });

  // Every loop the builder produces carries the id it was built for, so the
  // model can report which session it is. This is the wiring test: the
  // loop-level behaviour is covered in src/agent, but only the builder knows
  // the id.
  it("stamps the session id", async () => {
    let system = "";
    const provider = providerFunc((_signal: AbortSignal | undefined, req: Request) => {
      system = req.system ?? "";
      return Promise.resolve(finalResp("ok"));
    });
    const factory = newAgentBuilderWith(minimalLoopConfig("test"), provider);

    const id = "agent-session-42";
    const loop = await factory.Build(id, false);
    await loop.run(undefined, "which session is this?");
    expect(system).toContain("Session ID: " + id);
  });
});

describe("planMentionRiskyTool", () => {
  const risky = ["shell", "file_write"];
  const cases: Array<[name: string, plan: string, want: boolean]> = [
    ["no risky tool", "I'll read the docs and then answer directly", false],
    ["names shell", "I'll run a shell command to inspect the logs", true],
    ["names file_write", "I'll use file_write to persist the result", true],
    ["empty plan", "", false],
  ];

  for (const [name, plan, want] of cases) {
    it(name, () => {
      expect(planMentionRiskyTool(plan, risky)).toBe(want);
    });
  }

  // Empty risky set -> never prompts, even when the plan clearly acts
  it("empty risky set never flags a plan", () => {
    expect(planMentionRiskyTool("run a shell command", [])).toBe(false);
  });
});

// Q32 end to end at the builder: a loop built before a plugin is installed
// advertises its tools only from the turn after the install — never mid-turn —
// because run re-resolves the tool set and the dispatcher's plugin handlers at
// turn start (adr/agents-concept.md A7).
describe("live grant", () => {
  const fixture = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../dist/plugin/testplugin/main.js",
  );
  const tmp: string[] = [];
  let mgr: Manager | null = null;
  afterAll(async () => {
    await mgr?.stopAll().catch(() => {});
    for (const d of tmp) rmSync(d, { recursive: true, force: true });
  });

  // The manager spawns binary paths directly, so the test uses an executable
  // wrapper around the compiled testplugin fixture, like the Go test builds
  // the fixture binary.
  function buildTestplugin(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nine-builder-"));
    tmp.push(dir);
    const bin = path.join(dir, "testplugin");
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
    return bin;
  }

  it("grants a new plugin tool from the next turn", async () => {
    const bin = buildTestplugin();

    mgr = newManager("");
    await mgr.loadUserPlugins(path.join(tmp[0]!, "empty-user-dir")); // nothing running yet

    const lc = minimalLoopConfig("test");
    lc.mgr = mgr;
    const f = newAgentBuilderWith(lc, finalProvider("ok"));

    // The executor role holds every tool, so a plugin tool is advertised once
    // the roster has it.
    const loop = await f.buildForRole("agent-live", { role: "executor" });
    const hasEcho = (): boolean => loop.currentTools().some((tw) => tw.tool.name === "echo");
    expect(hasEcho()).toBe(false);
    await loop.run(undefined, "hi");
    expect(hasEcho()).toBe(false);

    // Install the plugin into the running manager (the daemon's install path).
    const binBytes = readFileSync(bin);
    const name = await mgr.installUserPlugin({
      "liveplug.toml": Buffer.from('name = "liveplug"\nentrypoint = "./liveplug-bin"\n', "utf8"),
      "liveplug-bin": new Uint8Array(binBytes),
    });
    expect(name).toBe("liveplug");

    // The next turn picks the tool up.
    await loop.run(undefined, "hi again");
    expect(hasEcho()).toBe(true);
  }, 30_000);
});

// Compile-time checks the Go file makes: AgentBuilder.buildForRole satisfies
// LoopFactory, and the loop set is independent of the builder. The TS
// equivalents are exercised above: buildForRole returns the loop the daemon's
// LoopFactory signature wants, and newLoop works from bare parts.
describe("loop factory wiring", () => {
  it("builds a bare loop without the builder", async () => {
    const loop = newLoop(
      { role: OrchestratorRole, systemCore: "test", priority: PriorityConversation },
      newBuilder({ budget: 100_000 }),
      newQueue(finalProvider("ok"), 1),
      newDispatcher(),
    );
    const out = await loop.run(undefined, "hello");
    expect(out).toBe("ok");
  });
});
