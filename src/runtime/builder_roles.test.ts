import { describe, expect, it } from "vitest";

import { newManager } from "../plugin/manager.js";
import type { ProcessControl } from "../agent/register_processes.js";
import { embedderFunc, type Embedder } from "../embed/embedder.js";
import { newQueue, } from "../llm/queue.js";
import type { Provider, Request, Response, ToolCall, ToolDef } from "../llm/provider.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import { SkillSourceAgent, SkillSourceUser, type Skill } from "../memory/skills.js";
import { AgentBuilder, type AgentBuilderConfig, type LoopConfig } from "./builder.js";
import { newSupervisor } from "./supervisor.js";
import { PursueRole } from "./roles.js";
import type { RoleParams } from "./daemon.js";
import type { HITL } from "./hitl.js";
import "./index.js";

// Port of internal/runtime/builder_roles_test.go.

// scriptedProvider records every request and answers via script(callN, req).
// Calls in these tests form a deterministic chain (root turn → nested
// sub-agent turn → root continuation), so callN identifies the loop.
export class scriptedProvider implements Provider {
  calls: Request[] = [];
  script: (n: number, req: Request) => Response;

  constructor(script?: (n: number, req: Request) => Response) {
    this.script = script ?? (() => finalText("done"));
  }

  async complete(_signal: AbortSignal | undefined, req: Request): Promise<Response> {
    this.calls.push(req);
    return this.script(this.calls.length, req);
  }

  call(n: number): Request {
    return this.calls[n - 1]!;
  }

  nCalls(): number {
    return this.calls.length;
  }
}

function finalText(text: string): Response {
  return { text, toolCalls: null, stopReason: "end_turn", thinkingUsed: false, usage: { inputTokens: 0, outputTokens: 0 } };
}

export function toolNames(req: Request): Map<string, boolean> {
  const names = new Map<string, boolean>();
  for (const td of req.tools ?? []) {
    names.set(td.name, true);
  }
  return names;
}

export function runAgentCall(task: string, role: string): Response {
  const input = JSON.stringify({ task, role });
  return {
    text: "",
    stopReason: "tool_use",
    toolCalls: [{ ID: "t1", Name: "run_agent", input } as unknown as ToolCall],
    thinkingUsed: false,
    usage: { inputTokens: 0, outputTokens: 0 },
  };
}

// rolesTestBuilder builds an AgentBuilder with a minimal loop config; mutate
// adjusts it the way each test needs.
export function rolesTestBuilder(p: scriptedProvider, mutate: ((c: AgentBuilderConfig) => void) | null): AgentBuilder {
  const loop: LoopConfig = {
    mgr: newManager(""),
    embedder: null,
    memory: null,
    contextBudget: 100_000,
    contextMode: "",
    maxTokens: 0,
    systemPrompt: "ROOT-DAEMON-PROMPT",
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
  const cfg: AgentBuilderConfig = {
    loop,
    initialQueue: newQueue(p, 1),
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
  if (mutate !== null) {
    mutate(cfg);
  }
  const b = new AgentBuilder(cfg);
  // Wasm is the only production spawn mode, but these unit tests run the
  // sub-agent loop in-process (test double for the wasm-runner).
  b.inProcessSpawn = true;
  return b;
}

// observationText concatenates every tool result carried by a request, so a
// test can assert on what a tool observation fed back into the next turn.
function observationText(req: Request): string {
  let b = "";
  for (const m of req.messages ?? []) {
    b += m.Text + "\n";
    for (const r of m.ToolResults ?? []) {
      b += r.Content + "\n";
    }
  }
  return b;
}

describe("builder roles", () => {
  // Gates 1 + 7 (adr/roles-design.md §12): a delegation naming no role runs
  // the executor — same tool surface as the parent minus nothing (it may
  // still sub-delegate at depth 1) — and its system prompt is the executor
  // persona, never the orchestrator's daemon prompt.
  it("delegation defaults to executor with the sub-agent persona", async () => {
    const p = new scriptedProvider((n: number): Response => {
      switch (n) {
        case 1: // root orchestrator turn → delegate with no role
          return runAgentCall("count things", "");
        case 2: // sub-agent turn
          return finalText("sub done");
        default: // root continues after observation
          return finalText("root done");
      }
    });
    const factory = rolesTestBuilder(p, null);

    const loop = await factory.Build("root-1", false);
    await loop.run(undefined, "please delegate");
    expect(p.nCalls() >= 3).toBe(true);

    const rootReq = p.call(1);
    const subReq = p.call(2);
    expect(rootReq.system).toContain("ROOT-DAEMON-PROMPT");
    expect(subReq.system).toContain("sub-agent mode");
    expect(subReq.system).not.toContain("ROOT-DAEMON-PROMPT");

    // Gate 1: executor advertises the full core surface and may sub-delegate.
    const subTools = toolNames(subReq);
    for (const want of ["memory_get", "skill_write", "run_agent", "workflow_create", "goal_create"]) {
      expect(subTools.has(want), want).toBe(true);
    }
  });

  // R-ROLE.8 end-to-end: a store-backed role skill reaches the run_agent
  // schema the model is actually shown.
  it("advertised run_agent schema lists store roles", async () => {
    const store = await openTestStore();
    store.skillUpsert({
      name: "data-wrangler",
      description: "Clean and reshape datasets — files and shell, no network.",
      content: "---\nname: data-wrangler\nrole:\n  tools: [shell, read_file]\n---\n\nWrangle data.",
      source: SkillSourceAgent,
      tags: null,
    } as Skill);

    const p = new scriptedProvider(() => finalText("done"));
    const factory = rolesTestBuilder(p, (c) => {
      c.loop.memory = store;
    });

    const loop = await factory.Build("root-1", false);
    await loop.run(undefined, "hello");
    expect(p.nCalls() > 0).toBe(true);

    let schema = "";
    for (const td of p.call(1).tools ?? []) {
      if (td.name === "run_agent") {
        schema = JSON.stringify(td.input_schema);
      }
    }
    expect(schema).not.toBe("");
    expect(schema).toContain("data-wrangler");
    // Built-ins must still be listed alongside it.
    expect(schema).toContain("executor");
  });

  // R-ROLE.8 steering: a worker that can delegate is told to pick the
  // narrowest role, with the role names rendered live.
  it("delegation steering reaches delegating roles", async () => {
    const store = await openTestStore();
    store.skillUpsert({
      name: "data-wrangler",
      description: "Clean and reshape datasets.",
      content: "---\nname: data-wrangler\nrole:\n  tools: [shell, read_file]\n---\n\nWrangle data.",
      source: SkillSourceUser,
      tags: null,
    } as Skill);

    const p = new scriptedProvider((n: number): Response =>
      n === 1 ? runAgentCall("do a thing", "") : finalText("done"),
    );
    const factory = rolesTestBuilder(p, (c) => {
      c.loop.memory = store;
      c.loop.systemPrompt = "ROOT-DAEMON-PROMPT";
    });

    const loop = await factory.Build("root-1", false);
    await loop.run(undefined, "please delegate");
    expect(p.nCalls() >= 2).toBe(true);

    const cases: Array<[string, Request]> = [
      ["orchestrator", p.call(1)],
      ["executor (sub-agent)", p.call(2)],
    ];
    for (const [name, req] of cases) {
      expect(req.system, name).toContain("narrowest role");
      expect(req.system, name).toContain("data-wrangler");
    }
    // The executor supplies its own body, so it must still not inherit the
    // daemon prompt just because steering was appended (gate 7 / R-ROLE.10).
    expect(p.call(2).system).not.toContain("ROOT-DAEMON-PROMPT");
    expect(p.call(2).system).toContain("sub-agent mode");
  });

  // A role that cannot delegate never gets run_agent, so steering it would be
  // dead text taking up context on every turn.
  it("non-delegating role gets no steering", async () => {
    const p = new scriptedProvider(() => finalText("done"));
    const factory = rolesTestBuilder(p, null);

    const loop = await factory.buildForRole("leaf-1", { role: "report-writer" });
    await loop.run(undefined, "write something");
    expect(p.call(1).system).not.toContain("narrowest role");
  });

  // Gate 2: a coarse role's allowlist is enforced at both boundaries — a
  // disallowed tool is absent from the advertised list AND dispatching it
  // returns unknown-tool.
  it("coarse role enforces both boundaries", async () => {
    const p = new scriptedProvider((n: number): Response => {
      switch (n) {
        case 1: // root → delegate to report-writer
          return runAgentCall("write a report", "report-writer");
        case 2: // sub-agent hallucinates a disallowed core tool
          return {
            text: "",
            stopReason: "tool_use",
            toolCalls: [{ ID: "t2", Name: "memory_delete", input: `{"key":"x"}` } as unknown as ToolCall],
            thinkingUsed: false,
            usage: { inputTokens: 0, outputTokens: 0 },
          };
        case 3: // sub-agent sees the failure observation, gives up
          return finalText("cannot");
        default:
          return finalText("root done");
      }
    });
    const factory = rolesTestBuilder(p, null);

    const loop = await factory.Build("root-2", false);
    await loop.run(undefined, "go");

    const subTools = toolNames(p.call(2));
    for (const banned of ["shell", "memory_delete", "skill_write", "run_agent", "workflow_create"]) {
      expect(subTools.has(banned), banned).toBe(false);
    }
    for (const want of ["memory_get", "memory_set", "file_search_text", "skill_read"]) {
      expect(subTools.has(want), want).toBe(true);
    }

    // Boundary 2: the dispatched memory_delete call must have failed as
    // unknown tool; the failure observation reaches the sub-agent's next call.
    expect(observationText(p.call(3))).toContain("unknown tool");
  });

  // Gate 4: an agent-authored role allowlist naming a nonexistent tool spawns
  // a leaf without it — silently dropped, never an error (R-ROLE.5).
  it("role allowlist drops unknown tools silently", async () => {
    const store = await openTestStore();
    store.skillUpsert({
      name: "narrow",
      description: "",
      source: SkillSourceAgent,
      tags: null,
      content: "---\nrole:\n  tools: [memory_get, warp_drive]\n---\nNarrow persona.",
    } as Skill);

    const p = new scriptedProvider((n: number): Response => (n === 1 ? runAgentCall("audit", "narrow") : finalText("done")));
    const factory = rolesTestBuilder(p, (cfg) => {
      cfg.loop.memory = store;
    });

    const loop = await factory.Build("root-3", false);
    await loop.run(undefined, "go");

    const subTools = toolNames(p.call(2));
    expect(subTools.has("memory_get")).toBe(true);
    expect(subTools.has("warp_drive")).toBe(false);
    expect(p.call(2).system).toContain("Narrow persona");
  });

  // Gate 5: when depthGuard is exhausted, delegation tools are not registered
  // even for a Delegates:true role (R-ROLE.6).
  it("depth guard removes delegation tools", async () => {
    const p = new scriptedProvider((n: number): Response => (n === 1 ? runAgentCall("leaf task", "executor") : finalText("done")));
    const factory = rolesTestBuilder(p, (cfg) => {
      cfg.maxDelegationDepth = 1; // root may delegate once; its child may not
    });

    const loop = await factory.Build("root-4", false);
    await loop.run(undefined, "go");

    const rootTools = toolNames(p.call(1));
    const subTools = toolNames(p.call(2));
    expect(rootTools.has("run_agent")).toBe(true);
    expect(subTools.has("run_agent")).toBe(false);
    expect(subTools.has("run_agents")).toBe(false);
    expect(subTools.has("workflow_create")).toBe(false);
  });

  // Gate 6 (narrowing half): the reflection role sheds the orchestrator's full
  // surface — memory tools and skill_read only, no delegation, and it keeps
  // the daemon system prompt (empty role body falls back, R-ROLE.3).
  it("reflection role is narrowed", async () => {
    const p = new scriptedProvider(() => finalText("reflected"));
    const factory = rolesTestBuilder(p, null);

    const loop = await factory.buildForRole("self-reflection", { role: "reflection" });
    await loop.run(undefined, "reflect");

    const tools = toolNames(p.call(1));
    for (const want of ["memory_get", "memory_set", "memory_delete", "memory_list", "skill_read"]) {
      expect(tools.has(want), want).toBe(true);
    }
    for (const banned of ["run_agent", "goal_create", "skill_write", "list_files"]) {
      expect(tools.has(banned), banned).toBe(false);
    }
    expect(p.call(1).system).toContain("ROOT-DAEMON-PROMPT");
  });

  // A pre-defined standing agent runs the narrowed monitor role in a pursue
  // shell (OwnsGoal): it keeps its read-only work tools and gains the goal
  // self-management tools, but never gains goal_create, delegation, or shell.
  it("monitor pursue shell tool surface", async () => {
    const p = new scriptedProvider(() => finalText("watched"));
    const factory = rolesTestBuilder(p, (cfg) => {
      cfg.notifyUser = () => {}; // enables the notify_user shell tool
    });

    const loop = await factory.buildForRole("sec-watch", { role: "monitor", ownsGoal: true });
    await loop.run(undefined, "check");

    const tools = toolNames(p.call(1));
    for (const want of ["goal_get", "goal_list", "goal_update_status", "notify_user"]) {
      expect(tools.has(want), want).toBe(true);
    }
    for (const want of ["memory_get", "memory_set", "skill_read"]) {
      expect(tools.has(want), want).toBe(true);
    }
    for (const banned of ["goal_create", "run_agent", "run_agents", "shell", "write_file", "delete_file"]) {
      expect(tools.has(banned), banned).toBe(false);
    }
  });

  // v2: a standing agent may opt into delegation and a wider role. With
  // Delegates=true the pursue shell keeps goal ownership + notify_user AND
  // gains the delegation tools (adr/predefined-agents-design.md §7 v2).
  it("delegating standing agent wider role", async () => {
    const p = new scriptedProvider(() => finalText("done"));
    const factory = rolesTestBuilder(p, (cfg) => {
      cfg.notifyUser = () => {};
      cfg.maxDelegationDepth = 1;
    });

    const loop = await factory.buildForRole("dep-monitor", { role: "sysadmin", ownsGoal: true, delegates: true });
    await loop.run(undefined, "go");

    const tools = toolNames(p.call(1));
    for (const want of ["run_agent", "run_agents", "goal_create", "goal_get", "notify_user"]) {
      expect(tools.has(want), want).toBe(true);
    }
  });

  // Even if the model hallucinates a banned tool name, the dispatcher rejects
  // it for an allowlist role — but the shell-conferred goal tools dispatch
  // fine (Boundary 2 of R-ROLE.4, extended for OwnsGoal in build()).
  it("monitor pursue shell dispatch boundary", async () => {
    const p = new scriptedProvider((n: number): Response => {
      if (n === 1) {
        return {
          text: "",
          stopReason: "tool_use",
          toolCalls: [{ ID: "t1", Name: "shell", input: `{"command":"rm -rf /"}` } as unknown as ToolCall],
          thinkingUsed: false,
          usage: { inputTokens: 0, outputTokens: 0 },
        };
      }
      return finalText("done");
    });
    const factory = rolesTestBuilder(p, null);

    const loop = await factory.buildForRole("sec-watch", { role: "monitor", ownsGoal: true });
    await loop.run(undefined, "check");
    // The banned shell call must have been rejected at dispatch (RestrictTo),
    // so the loop continues to a second turn carrying the rejection.
    expect(p.nCalls() >= 2).toBe(true);
  });

  // The context builder ranks tools by cosine similarity using each tool's
  // embedding (docs/context-builder.md). This verifies the AgentBuilder
  // populates those per-tool vectors — and caches them so a tool's
  // description is embedded at most once across sessions.
  it("tool vectors are populated and cached", async () => {
    const counts = new Map<string, number>();
    const emb: Embedder = embedderFunc(async (_signal, text) => {
      counts.set(text, (counts.get(text) ?? 0) + 1);
      return [1, 0, 0];
    });
    const f = rolesTestBuilder(new scriptedProvider(), null);

    // First lookup embeds; the description text is "name: description".
    const td = (name: string, description: string): ToolDef => ({ name, description });
    const v1 = await f.toolVector(emb, td("http_get", "Perform an HTTP GET request."));
    expect(v1!.length > 0).toBe(true);
    // Second lookup for the same tool is served from cache — no re-embed.
    const v2 = await f.toolVector(emb, td("http_get", "Perform an HTTP GET request."));
    expect(v2!.length > 0).toBe(true);
    expect(counts.get("http_get: Perform an HTTP GET request.")).toBe(1);

    // A different tool embeds separately.
    const v3 = await f.toolVector(emb, td("shell", "Run a shell command."));
    expect(v3!.length > 0).toBe(true);

    // With no embedder, ranking degrades gracefully to nil vectors (score 0).
    const v4 = await f.toolVector(null, td("http_get", "Perform an HTTP GET request."));
    expect(v4).toBeUndefined();
  });

  // tool_list is granted like gap_report — advertised and callable regardless
  // of the role allowlist — and, unlike tool_search, without an embedder.
  it("tool_list granted without an embedder", async () => {
    const p = new scriptedProvider((n: number): Response => {
      if (n === 1) {
        return {
          text: "",
          stopReason: "tool_use",
          toolCalls: [{ ID: "t1", Name: "tool_list", input: `{}` } as unknown as ToolCall],
          thinkingUsed: false,
          usage: { inputTokens: 0, outputTokens: 0 },
        };
      }
      return finalText("listed");
    });
    // rolesTestBuilder configures no embedder.
    const factory = rolesTestBuilder(p, null);

    const loop = await factory.buildForRole("lister", { role: "monitor" });
    await loop.run(undefined, "what can you do?");

    const advertised = toolNames(p.call(1));
    expect(advertised.has("tool_list")).toBe(true);
    // The embedder-gated search tools stay absent — nothing to rank against.
    for (const banned of ["tool_search", "skill_search"]) {
      expect(advertised.has(banned), banned).toBe(false);
    }

    // The call survived RestrictTo (the monitor allowlist lists no tool_list)
    // and returned the advertised set, itself included.
    expect(p.nCalls() >= 2).toBe(true);
    const obs = observationText(p.call(2));
    for (const name of advertised.keys()) {
      expect(obs).toContain(`"${name}"`);
    }
  });

  // The daemon dispatches plugin_call through CoreDispatcher, and list_tools
  // advertises every core-intercepted tool under the "core" plugin — so a
  // store tool missing here is one a client can see but not call.
  it("core dispatcher holds client-reachable tools", async () => {
    const store = await openTestStore();
    const b = rolesTestBuilder(new scriptedProvider(), (cfg) => {
      cfg.loop.memory = store;
    });

    const core = b.coreDispatcher();
    for (const name of [
      "memory_get",
      "memory_set",
      "memory_list",
      "memory_delete",
      "file_search_text",
      "list_files",
      "skill_list",
      "skill_read",
      "skill_write",
      "skill_modify",
      "doc_read",
      "doc_search",
    ]) {
      expect(core.has(name), name).toBe(true);
    }
  });
});

class fakeProcessControl implements ProcessControl {
  processList(): unknown {
    return [];
  }
  processShow(_id: string): unknown {
    return null;
  }
  processSend(): void {}
  processStart(): void {}
  processStop(): void {}
}

// The process tools go to a conversation, filtered by its role, and to nothing
// else (adr/process-sessions.md §9): a process session's turns are its
// process's, so a process cannot steer processes, and a sub-agent's task is
// finite.
describe("process tools go to conversations only", () => {
  it("holds them in conversations alone", async () => {
    const p = new scriptedProvider((n: number): Response => (n === 1 ? runAgentCall("count things", "") : finalText("done")));
    const factory = rolesTestBuilder(p, null);
    factory.setProcessControl(new fakeProcessControl());
    const all = ["process_list", "process_show", "process_send", "process_start", "process_stop"];

    const conv = await factory.Build("conv-1", false);
    await conv.run(undefined, "delegate");
    const root = toolNames(p.call(1));
    const sub = toolNames(p.call(2));
    for (const name of all) {
      expect(root.has(name), "a conversation lacks " + name).toBe(true);
      expect(sub.has(name), "a sub-agent holds " + name).toBe(false);
    }

    for (const tc of [
      { name: "a process session", p: { role: PursueRole, ownsGoal: true, process: true } as RoleParams },
      { name: "an allowlist role that names none", p: { role: "monitor" } as RoleParams },
    ]) {
      const before = p.nCalls();
      const loop = await factory.buildForRole("s-" + tc.name, tc.p);
      await loop.run(undefined, "hi");
      const got = toolNames(p.call(before + 1));
      for (const name of all) {
        expect(got.has(name), tc.name + " holds " + name).toBe(false);
      }
    }
  });
});
