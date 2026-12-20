import * as llm from "../llm/index.js";
import * as protocol from "../protocol/index.js";
import type { Dispatcher } from "../agent/dispatcher.js";
import { signalValue } from "./handlers.js";

// llmCompleteArgs is the wire shape of the llm_complete tool's input: an
// llm.Request without its callback fields, which cannot cross a process
// boundary (adr/agent-processes.md §3, Q1). Wire type: json tag names.
export interface llmCompleteArgs {
  system?: string;
  messages: llm.Message[];
  tools?: llm.ToolDef[];
  max_tokens?: number;
  think?: boolean | null; // Go *bool
}

// llmCompleteToolName is the one daemon-side LLM entry point for wasm workers
// child processes. The daemon refuses it on connections that have not
// registered as a worker (see handlePluginCall/handleToolCall).
export const llmCompleteToolName = "llm_complete";

// llmChunkJournal is carried in the context of an llm_complete dispatch: the
// daemon's handleToolCall sets it for registered worker connections so streamed
// chunks are journaled under the calling worker's agent id (adr/agent-processes.md
// §3: chunks come back as journal events).
export type llmChunkJournal = (msg: protocol.Msg) => void;

// Go carries these as context.Context keys (ctx.Value). AbortSignal cannot hold
// values, so the package keeps a side table keyed by the signal object
// (handlers.ts's signalWithValue/signalValue — the mcp/requestid.ts WeakMap
// pattern); the key classes below mirror Go's empty-struct key types.
export class llmChunkJournalKey {}
export class workerAgentIDKey {}

// registerLLMCompleteTool wires llm_complete onto d: the request enters the
// daemon's single llm.Queue, so the concurrency cap, rate-limit backoff and
// usage recording stay single-owner, and provider credentials never leave the
// daemon. It is injected on the core dispatcher only — never into
// InterceptedDefs — so agent loops never see it as a model-callable tool.
export function registerLLMCompleteTool(d: Dispatcher, queue: () => llm.Queue | null): void {
  d.injectHandler(llmCompleteToolName, async (signal, args) => {
    const q = queue();
    if (q === null) {
      throw new Error("llm_complete: no LLM queue configured");
    }
    let a: llmCompleteArgs;
    try {
      a = (typeof args === "string" ? JSON.parse(args) : args) as llmCompleteArgs;
    } catch (err) {
      throw new Error(`llm_complete: ${(err as Error).message}`, { cause: err });
    }
    if (a.messages === undefined || a.messages.length === 0) {
      throw new Error("llm_complete: messages is required");
    }
    const req: llm.Request = {
      system: a.system,
      messages: a.messages,
      tools: a.tools,
      maxTokens: a.max_tokens,
      think: a.think ?? undefined,
    };
    // Streamed chunks cannot ride the request/response reply; journal them
    // as events under the calling worker's agent id when the daemon set a
    // journaller in the context (worker connections).
    const j = signalValue<llmChunkJournal>(signal, llmChunkJournalKey);
    if (j !== undefined) {
      const agentID = signalValue<string>(signal, workerAgentIDKey) ?? "";
      req.onChunk = (chunk) => j(protocol.newResponseChunkMsg(agentID, chunk));
      req.onThinkingChunk = (chunk) => j(protocol.newThinkingChunkMsg(agentID, chunk));
    }
    const resp = await q.submit(signal, 0, req);
    // Go marshals llm.Response with its no-tag field names (Text/ToolCalls/
    // StopReason/ThinkingUsed/Usage{InputTokens,OutputTokens}); the worker's
    // wireLLMResponse reads those keys, so convert at this boundary.
    const wire = {
      Text: resp.text,
      ToolCalls: resp.toolCalls,
      StopReason: resp.stopReason,
      ThinkingUsed: resp.thinkingUsed,
      Usage: { InputTokens: resp.usage.inputTokens, OutputTokens: resp.usage.outputTokens },
    };
    return JSON.stringify(wire);
  });
}
