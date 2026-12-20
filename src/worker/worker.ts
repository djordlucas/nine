// Package worker runs one spawned sub-agent loop on behalf of the daemon —
// adr/agent-processes.md (OS process children) and adr/wasm-agents.md (wasm
// modules bridged by the wasm-runner). It registers on the daemon, takes
// one worker_task, and runs it with every tool call and the LLM call
// forwarded over the protocol client; the daemon stays the single owner of
// the store, the queue and the enforcement points.
//
// Ported from nine/internal/worker/worker.go.
import process from "node:process";

import { newDispatcher } from "../agent/dispatcher.js";
import { newLoop, type Config as LoopConfig, type Hooks, type ToolOutcome } from "../agent/loop.js";
import { AskHumanDef } from "../agent/register_human.js";
import { newBuilder, type ToolWithVector } from "../context/index.js";
import {
  newQueue, PriorityBackground,
  type Message, type Provider, type Request, type Response, type ToolDef,
} from "../llm/index.js";
import {
  type Client, type Msg, type ToolSummary, TypeWorkerTask,
  newContextUpdateMsg, newPlanEndMsg, newPlanStartMsg, newResponseChunkMsg,
  newStageMsg, newThinkingChunkMsg, newThinkingMsg, newToolEndMsg, newToolStartMsg,
} from "../protocol/index.js";

/** errMessage is the `err` half of Go's fmt.Errorf("...: %w", err). */
function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Run executes a single worker task over cl and reports the result back. cl
// may be a socket client (process children) or an IO client bridged to the
// daemon socket by the wasm-runner (wasm modules). pid is the worker's process
// id as registered on the daemon; 0 means "ask the OS" — under wasip2
// os.Getpid() is 0 (WASI exposes no pid), so the wasm-runner passes its own
// pid through the module's argv.
export async function run(
  cl: Client,
  agentID: string,
  role: string,
  parentID: string,
  pid: number,
): Promise<void> {
  if (pid === 0) {
    pid = process.pid;
  }
  try {
    await cl.registerAgentWorker(agentID, role, parentID, pid);
  } catch (err) {
    throw new Error(`register: ${errMessage(err)}`);
  }
  let task: Msg;
  try {
    task = await cl.recv();
  } catch (err) {
    throw new Error(`waiting for task: ${errMessage(err)}`);
  }
  if (task.type !== TypeWorkerTask) {
    // Go %q quotes the string; JSON.stringify quotes it the same way.
    throw new Error(`expected worker_task, got ${JSON.stringify(task.type)}`);
  }

  // Every tool the daemon advertises becomes a forwarding handler over the
  // client; the daemon's dispatcher (role-scoped, gated, store-bound) runs
  // the real one. The worker implements no tool itself.
  let tools: ToolSummary[];
  try {
    tools = await cl.listTools();
  } catch (err) {
    throw new Error(`list tools: ${errMessage(err)}`);
  }
  const d = newDispatcher();
  const defs: ToolWithVector[] = []; // Go make(..., 0, len(tools)+1): capacity only
  const advertised = new Set<string>();
  for (const t of tools) {
    const name = t.name;
    advertised.add(name);
    d.injectHandler(name, (_signal: AbortSignal | undefined, args: unknown) => cl.callTool(name, args, false));
    defs.push({ tool: toolDefFromSummary(t) });
  }
  // Children get ask_human mapped onto the worker_ask wire verb: the
  // question is owned by the parent session, which is where a human answers
  // it (adr/agent-processes.md P2). The daemon never sees this tool call —
  // the worker intercepts it here.
  if (!advertised.has("ask_human")) {
    defs.push({ tool: AskHumanDef });
  }
  d.injectHandler("ask_human", async (_signal: AbortSignal | undefined, args: unknown) => {
    // args is the parsed JSON value (Go json.RawMessage → unknown); a string
    // is re-parsed so a raw-message dispatcher still works.
    let req: { question?: unknown; options?: unknown };
    try {
      const parsed: unknown = typeof args === "string" ? JSON.parse(args) : args;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("json: cannot unmarshal value into ask_human request");
      }
      req = parsed as typeof req;
    } catch (err) {
      throw new Error(`ask_human: ${errMessage(err)}`);
    }
    if (typeof req.question !== "string" || req.question.trim() === "") {
      throw new Error("ask_human: question is required");
    }
    const options = Array.isArray(req.options) ? (req.options as string[]) : [];
    return cl.askWorker(req.question, options, parentID);
  });

  const loop = newLoop(
    {
      sessionID: agentID,
      role,
      systemCore: task.system ?? "",
      priority: PriorityBackground,
      tools: defs,
      planMode: "off",
    } satisfies LoopConfig,
    newBuilder({ budget: 100_000 }),
    newQueue(wireProvider(cl), 1),
    d,
  );

  // Progress events stream back to the daemon's journal sink, forced onto
  // this worker's agent id there.
  const emit = (m: Msg): void => {
    void cl.sendWorkerEvent(m).catch((err) => {
      // Go: fmt.Fprintln(os.Stderr, "worker: send event:", err)
      console.error("worker: send event:", err);
    });
  };
  loop.setHooks({
    onContextUpdate: (used: number, budget: number) => emit(newContextUpdateMsg(agentID, used, budget)),
    onToolStart: (name: string, displayName: string, backend: string, input: unknown) =>
      emit(newToolStartMsg(agentID, name, displayName, backend, input)),
    onToolEnd: (name: string, displayName: string, backend: string, input: unknown, out: ToolOutcome) =>
      emit(newToolEndMsg(agentID, name, displayName, backend, input, out.output)),
    onChunk: (chunk: string) => emit(newResponseChunkMsg(agentID, chunk)),
    onThinkingChunk: (chunk: string) => emit(newThinkingChunkMsg(agentID, chunk)),
    onThinking: (n: number, think: boolean) => emit(newThinkingMsg(agentID, n, think)),
    onStage: (label: string) => emit(newStageMsg(agentID, label)),
    onPlanStart: () => emit(newPlanStartMsg(agentID)),
    onPlanEnd: () => emit(newPlanEndMsg(agentID)),
  } satisfies Hooks);

  // context.Background() → undefined (no cancellation).
  let result: string;
  let status = "done";
  try {
    result = await loop.run(undefined, task.text ?? "");
  } catch (runErr) {
    status = "failed";
    result = errMessage(runErr);
  }
  await cl.sendWorkerResult(task.id ?? "", result, status);
}

// toolDefFromSummary builds an llm.ToolDef from a daemon tool summary; the
// wire field names (name/description/input_schema) are the ToolDef's own.
function toolDefFromSummary(t: ToolSummary): ToolDef {
  return { name: t.name, description: t.description, input_schema: t.input_schema };
}

// toolDefToWire strips displayName: it carries Go's json:"-", so it never
// crosses the wire even though JSON.stringify would include the TS property.
function toolDefToWire(t: ToolDef): unknown {
  return { name: t.name, description: t.description, input_schema: t.input_schema };
}

// wireLLMArgs is the wire shape of the llm_complete tool's input: an
// llm.Request without its callback fields, which cannot cross a process
// boundary (adr/agent-processes.md §3, Q1). Field names are the Go json tags
// verbatim; omitempty keys are set to undefined so JSON.stringify drops them
// exactly where Go's encoding/json would.
interface wireLLMArgs {
  system?: string;
  messages: Message[] | null; // no omitempty in Go: a nil slice marshals to null
  tools?: unknown[];
  max_tokens?: number;
  think?: boolean; // Go *bool: undefined (nil) is omitted
}

// wireLLMResponse is llm.Response on the llm_complete reply. Go's Response
// has no json tags, so the wire keys are the Go field names (Text/ToolCalls/
// StopReason/ThinkingUsed/Usage), while the ported llm package keeps the
// internal Response camelCase — convert at this boundary. ToolCall is already
// wire-shaped (ID/Name/input).
interface wireLLMResponse {
  Text?: string;
  ToolCalls?: Response["toolCalls"];
  StopReason?: string;
  ThinkingUsed?: boolean;
  Usage?: { InputTokens?: number; OutputTokens?: number };
}

// wireProvider is an llm.Provider that forwards completions to the daemon's
// llm_complete tool, so the worker's calls enter the daemon's single
// llm.Queue (adr/agent-processes.md Q1). Streamed-chunk callbacks cannot
// cross the wire; the final response is returned whole.
function wireProvider(cl: Client): Provider {
  return {
    async complete(_signal: AbortSignal | undefined, req: Request): Promise<Response> {
      const args = JSON.stringify({
        system: req.system ? req.system : undefined, // omitempty: "" dropped
        messages: req.messages ?? null,
        tools:
          req.tools && req.tools.length > 0 ? req.tools.map(toolDefToWire) : undefined, // omitempty
        max_tokens: req.maxTokens ? req.maxTokens : undefined, // omitempty: 0 dropped
        think: req.think, // undefined (nil *bool) dropped
      } satisfies wireLLMArgs);
      // CallTool takes the args as a parsed value; re-parsing re-embeds the
      // marshaled wireLLMArgs raw, exactly like Go's json.RawMessage.
      const out = await cl.callTool("llm_complete", JSON.parse(args), false);
      let wire: wireLLMResponse;
      try {
        wire = JSON.parse(out) as wireLLMResponse;
      } catch (err) {
        throw new Error(`llm_complete: bad response: ${errMessage(err)}`);
      }
      return {
        text: wire.Text ?? "",
        toolCalls: wire.ToolCalls ?? null,
        stopReason: wire.StopReason ?? "",
        thinkingUsed: wire.ThinkingUsed ?? false,
        usage: {
          inputTokens: wire.Usage?.InputTokens ?? 0,
          outputTokens: wire.Usage?.OutputTokens ?? 0,
        },
      };
    },
  };
}
