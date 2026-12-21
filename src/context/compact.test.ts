import { describe, expect, it } from "vitest";
import * as llm from "../llm/index.js";
import {
  clip,
  cutIndex,
  estimateTokensFromChars,
  estimateTokensToChars,
  isOverflow,
  MaxMessageChars,
  requestChars,
  render,
  summarize,
  SummarizerPrompt,
} from "./compact.js";

function msg(role: string, text: string): llm.Message {
  return { Role: role, Text: text, ToolCalls: null, ToolResults: null };
}

describe("cutIndex", () => {
  const messages: llm.Message[] = [
    msg("user", "first task"),
    msg("assistant", "answer one"),
    { Role: "user", Text: "", ToolCalls: null, ToolResults: [{ ToolCallID: "call_1", Content: "big output", IsError: false }] },
    msg("assistant", "answer two"),
    msg("user", "second task"),
    msg("assistant", "final answer"),
  ];

  it("keeps from the last user message with a generous budget", () => {
    expect(cutIndex(messages, 1_000_000)).toBe(4);
  });

  it("has nothing to fold for a single-message history", () => {
    expect(cutIndex(messages.slice(0, 1), 1_000_000)).toBe(0);
  });

  it("never lands the cut on a tool-result message", () => {
    const msize = (i: number): number => JSON.stringify(messages[i]).length;
    const keep = msize(5) + 10;
    const got = cutIndex(messages, keep);
    expect(got).not.toBe(2);
    expect(got).toBe(5);
  });

  it("cuts at the last user message when it fits", () => {
    const msize = (i: number): number => JSON.stringify(messages[i]).length;
    const keep = msize(4) + msize(5) + 10;
    expect(cutIndex(messages, keep)).toBe(4);
  });
});

describe("isOverflow", () => {
  it.each([
    ["llm: 400 Bad Request: context length exceeded", true],
    ["422: prompt is too long for the model", true],
    ["request 413: total tokens exceed the context window", true],
    ["500 internal error", false],
    ["llm: connection refused", false],
  ])("%s → %s", (text, want) => {
    expect(isOverflow(new Error(text))).toBe(want);
  });

  it("is false for null", () => {
    expect(isOverflow(null)).toBe(false);
  });
});

describe("requestChars and estimates", () => {
  it("counts more than the system alone", () => {
    const chars = requestChars("system", [msg("user", "hi")], undefined);
    expect(chars).toBeGreaterThan("system".length);
  });

  it("converts chars and tokens in both directions", () => {
    expect(estimateTokensFromChars(3450)).toBe(1000);
    expect(estimateTokensToChars(1000)).toBe(3450);
  });
});

describe("summarize", () => {
  it("merges chunks, carrying the previous summary forward", async () => {
    const window = 100;
    const messages = [msg("user", "a".repeat(200)), msg("assistant", "b".repeat(200))];
    const prompts: string[] = [];
    const submit = async (_signal: AbortSignal | undefined, _priority: number, req: llm.Request): Promise<llm.Response> => {
      prompts.push(req.messages![0]!.Text);
      expect(req.system).toBe(SummarizerPrompt);
      const n = prompts.length;
      return { text: "s".repeat(10) + String(n), stopReason: "end_turn" } as unknown as llm.Response;
    };
    const out = await summarize(undefined, submit, 1, "", messages, window);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("The summary so far");
    expect(out).toBe("s".repeat(10) + "2");
  });

  it("errors on empty without a previous summary, returns it with one", async () => {
    const submit = async (): Promise<llm.Response> => {
      throw new Error("submit called for empty conversation");
    };
    await expect(summarize(undefined, submit, 1, "", undefined, 1000)).rejects.toThrow();
    const out = await summarize(undefined, submit, 1, "previous", undefined, 1000);
    expect(out).toBe("previous");
  });
});

describe("render and clip", () => {
  it("renders an assistant tool call", () => {
    const m: llm.Message = {
      Role: "assistant",
      Text: "hello",
      ToolCalls: [{ ID: "call_1", Name: "shell", input: { cmd: "ls" } }],
      ToolResults: null,
    };
    const r = render(m);
    expect(r).toContain("[assistant]");
    expect(r).toContain("hello");
    expect(r).toContain("→ shell(");
  });

  it("renders a tool result", () => {
    const tr: llm.Message = {
      Role: "user",
      Text: "",
      ToolCalls: null,
      ToolResults: [{ ToolCallID: "call_1", Content: "out", IsError: false }],
    };
    expect(render(tr)).toContain("[result of tool call call_1]");
  });

  it("clips a long message with a marker", () => {
    const long = "x".repeat(MaxMessageChars + 100);
    const c = clip(long);
    expect(c).toContain("characters cut");
    expect(c.length).toBeGreaterThanOrEqual(MaxMessageChars);
  });
});
