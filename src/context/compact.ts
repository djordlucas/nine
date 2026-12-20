/**
 * Context compaction (port of nine/internal/context/compact.go;
 * adr/context-compaction.md), ported from seven's
 * seven/agent/compact.py. When an agent whose context mode is "compact" nears
 * the model's context window, the older part of its conversation is folded
 * into a summary the model writes itself; the summary rides at the end of the
 * system prompt and only the recent part is still sent message by message.
 * Folded messages stay in the loop's history checkpoint — they are kept on
 * disk, just no longer sent.
 */
import { Buffer } from "node:buffer";

import type * as llm from "../llm/index.js";
import { goMarshal } from "../mcp/mcp.js";

import { byteLen, bytesPerTokenDen, bytesPerTokenNum, rawJSON } from "./builder.js";

/** A request estimated above this share of the context window is compacted before it is sent. */
export const CompactAt = 0.75;

/** After compaction, the recent messages kept verbatim fit in this share of the window. */
export const KeepShare = 0.25;

/** One summarization request carries at most this share of the window of conversation, so summarizing a long history cannot itself overflow. */
export const ChunkShare = 0.5;

/** The summary's own budget, as a share of the window. */
export const SummaryShare = 0.08;

/** Longest piece of one message shown to the summarizer, in characters. */
export const MaxMessageChars = 4_000;

/**
 * SummarizerPrompt is the summarizer's system prompt; also how a scripted
 * model in tests recognises the call.
 */
export const SummarizerPrompt = `You summarize an AI agent's conversation so the agent can continue its work without the original messages.

Write to the agent, in the second person. Keep:
- every request and instruction it was given (by the user or another agent), verbatim when short, and who gave it;
- the task in progress, what is done, and the next step;
- decisions and the reasons for them;
- facts it will need again: file and database paths, tool names, run ids, agent ids, commands, errors and how they were fixed;
- what is still open or promised.

Drop small talk, superseded attempts, and tool output that is no longer needed. When given a summary so far, merge it with the new part into one summary. Use short sections and bullet lists.`;

/**
 * SummaryLead is the user line that precedes the kept part of the history
 * once a summary exists and the kept part does not start with a user message.
 */
export const SummaryLead = "(Earlier messages are summarized in the system prompt. Continue.)";

/** summarySection wraps the summary in the system prompt. */
export function summarySection(summary: string): string {
  if (summary === "") {
    return "";
  }
  return "## Conversation summary (earlier messages were folded into this)\n\n" + summary;
}

// marshalMessage is Go's json.Marshal(m) for llm.Message: no json tags there, so
// the wire keys are the field names, and nil slices marshal to null. goMarshal
// adds encoding/json's default HTML escaping, so the bytes match Go's.
function marshalMessage(m: llm.Message): string {
  return goMarshal({
    Role: m.Role,
    Text: m.Text,
    ToolCalls: m.ToolCalls === null || m.ToolCalls === undefined ? null : m.ToolCalls.map(marshalToolCall),
    ToolResults: m.ToolResults === null || m.ToolResults === undefined ? null : m.ToolResults.map(marshalToolResult),
  });
}

// marshalToolCall mirrors llm.ToolCall's wire shape: untagged ID/Name keep their
// Go names, `input` is omitempty.
function marshalToolCall(tc: llm.ToolCall): Record<string, unknown> {
  const wire: Record<string, unknown> = { ID: tc.ID, Name: tc.Name };
  if (tc.input !== undefined) {
    wire.input = tc.input;
  }
  return wire;
}

// marshalToolResult mirrors llm.ToolResult: no json tags, so the Go field names
// are the wire keys.
function marshalToolResult(tr: llm.ToolResult): Record<string, unknown> {
  return { ToolCallID: tr.ToolCallID, Content: tr.Content, IsError: tr.IsError };
}

// marshalToolDef mirrors llm.ToolDef's json tags: name, description,
// input_schema (omitempty); displayName is json:"-" and never sent.
function marshalToolDef(t: llm.ToolDef): string {
  const wire: Record<string, unknown> = { name: t.name, description: t.description };
  if (t.input_schema !== undefined) {
    wire.input_schema = t.input_schema;
  }
  return goMarshal(wire);
}

/** requestChars is the size of a request as sent, in characters (bytes, as Go's len counts). */
export function requestChars(system: string, messages: llm.Message[] | undefined, tools: llm.ToolDef[] | undefined): number {
  let n = byteLen(system);
  for (const m of messages ?? []) {
    n += byteLen(marshalMessage(m));
  }
  for (const t of tools ?? []) {
    n += byteLen(marshalToolDef(t));
  }
  return n;
}

/** estimateTokensFromChars turns a character count into the same token estimate the builder uses for budgeting. */
export function estimateTokensFromChars(chars: number): number {
  return Math.floor((chars * bytesPerTokenNum + bytesPerTokenDen - 1) / bytesPerTokenDen);
}

/**
 * cutIndex is where to cut a conversation: the index of the first message
 * kept. The kept part starts at a user or assistant message — never a message
 * carrying tool results, whose calls would be folded away — preferably at a
 * user message, and fits in keepChars when it can; otherwise it is the
 * shortest such part. 0 means nothing can be folded.
 */
export function cutIndex(messages: llm.Message[], keepChars: number): number {
  let size = 0;
  let atUser = 0;
  let atAny = 0;
  let last = 0;
  for (let i = messages.length - 1; i > 0; i--) {
    const m = messages[i]!;
    size += byteLen(marshalMessage(m));
    // A user message that carries tool results answers an assistant tool
    // call: cutting there orphans the result, which the API rejects.
    if ((m.ToolResults?.length ?? 0) > 0) {
      continue;
    }
    if (last === 0) {
      last = i;
    }
    if (size > keepChars) {
      break;
    }
    atAny = i;
    if (m.Role === "user") {
      atUser = i;
    }
  }
  if (atUser !== 0) {
    return atUser;
  }
  if (atAny !== 0) {
    return atAny;
  }
  return last;
}

const overflowRe = /\b(?:400|413|422)\b.*(?:context|token|too (?:long|large)|length|exceed)/;
const overflowRe2 = /(?:context|token|too (?:long|large)|length|exceed).*\b(?:400|413|422)\b/;

/** isOverflow reports whether err is the model refusing an over-long request. */
export function isOverflow(err: Error | null | undefined): boolean {
  if (err === null || err === undefined) {
    return false;
  }
  const text = err.message;
  return overflowRe.test(text) || overflowRe2.test(text) ||
    text.toLowerCase().includes("context length exceeded") ||
    text.toLowerCase().includes("prompt is too long");
}

/** render is one message as the summarizer reads it. */
export function render(m: llm.Message): string {
  switch (m.Role) {
    case "user":
      if ((m.ToolResults?.length ?? 0) > 0) {
        const parts: string[] = [];
        for (const tr of m.ToolResults ?? []) {
          parts.push(`[result of tool call ${tr.ToolCallID}]\n${clip(tr.Content)}`);
        }
        return parts.join("\n\n");
      }
      return "[user]\n" + clip(m.Text);
    default: { // assistant
      const parts: string[] = ["[assistant]"];
      if (m.Text !== "") {
        parts.push(clip(m.Text));
      }
      for (const c of m.ToolCalls ?? []) {
        parts.push(`→ ${c.Name}(${clip(rawJSON(c.input), 1_000)})`);
      }
      return parts.join("\n");
    }
  }
}

/**
 * summarize folds messages into previous (a summary of what came before
 * them, or ""), in chunks that each fit chunkChars, each chunk's summary
 * becoming the previous summary of the next. submit is the LLM call path
 * (the loop's queue); priority is the queue priority to run it at.
 */
export async function summarize(
  signal: AbortSignal | undefined,
  submit: (signal: AbortSignal | undefined, priority: number, req: llm.Request) => Promise<llm.Response>,
  priority: number,
  previous: string,
  messages: llm.Message[] | undefined,
  windowTokens: number,
): Promise<string> {
  const chunkChars = estimateTokensToChars(Math.trunc(windowTokens * ChunkShare));
  const maxTokens = Math.max(256, Math.floor(windowTokens * SummaryShare));
  let summary = previous;
  if (messages === undefined || messages.length === 0) {
    if (summary === "") {
      throw new Error("nothing to summarize");
    }
    return summary;
  }
  for (const chunk of chunks(renderAll(messages), chunkChars)) {
    let prompt = "";
    if (summary !== "") {
      prompt = "The summary so far:\n\n" + summary + "\n\n";
    }
    prompt += "The conversation" + (summary !== "" ? " since then" : "") + ":\n\n" + chunk +
      "\n\nWrite the " + (summary !== "" ? "merged " : "") +
      `summary, in at most ${Math.trunc((maxTokens * 6) / 10)} words.`;
    const resp = await submit(signal, priority, {
      system: SummarizerPrompt,
      messages: [{ Role: "user", Text: prompt, ToolCalls: null, ToolResults: null }],
      maxTokens,
    });
    const text = resp.text.trim();
    if (text === "") {
      throw new Error("the summarizer returned an empty summary");
    }
    summary = text;
  }
  return summary;
}

/** estimateTokensToChars is the inverse of estimateTokens, rounded down. */
export function estimateTokensToChars(tokens: number): number {
  return Math.trunc((tokens * bytesPerTokenDen) / bytesPerTokenNum);
}

export function renderAll(messages: llm.Message[]): string[] {
  const out: string[] = [];
  for (const m of messages) {
    out.push(render(m));
  }
  return out;
}

/**
 * chunks groups whole rendered messages, each group at most maxChars (a
 * longer message is a group alone). Lengths are bytes, as Go's len counts.
 */
export function chunks(parts: string[], maxChars: number): string[] {
  const out: string[] = [];
  let cur = "";
  for (const p of parts) {
    if (cur !== "" && byteLen(cur) + byteLen(p) + 2 > maxChars) {
      out.push(cur);
      cur = "";
    }
    if (cur !== "") {
      cur += "\n\n" + p;
    } else {
      cur = p;
    }
  }
  if (cur !== "") {
    out.push(cur);
  }
  return out;
}

/**
 * clip keeps the start and end of a long text, cutting the middle. Lengths are
 * bytes, as Go's len counts; decoding the cut re-encodes a split rune as U+FFFD,
 * which is also what Go's json.Marshal emits for it.
 */
export function clip(s: string, maxChars?: number): string {
  const max = maxChars ?? MaxMessageChars;
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= max) {
    return s;
  }
  const half = Math.trunc(max / 2);
  return buf.subarray(0, half).toString("utf8") +
    `\n… [${buf.length - max} characters cut] …\n` +
    buf.subarray(buf.length - half).toString("utf8");
}
