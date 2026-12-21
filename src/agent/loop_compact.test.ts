import { describe, expect, it } from "vitest";
import { Loop, newLoop, type Config, type ConversationState } from "./loop.js";
import { Dispatcher } from "./dispatcher.js";
import { newQueue, PriorityConversation, type Message, type Request, type Response } from "../llm/index.js";
import { newBuilder } from "../context/index.js";
import { SummarizerPrompt } from "../context/compact.js";
import { ContextModeCompact } from "../protocol/index.js";

function finalResp(text: string): Response {
  return { text, toolCalls: null, stopReason: "end_turn", thinkingUsed: false, usage: { inputTokens: 0, outputTokens: 0 } };
}

function bigMsg(role: string, text: string): Message {
  return { Role: role, Text: text, ToolCalls: null, ToolResults: null };
}

// compactProvider serves the summarizer (recognised by its system prompt)
// from summarize, then answers every other call from answers; on first main
// call it can be told to fail with an overflow error once.
function compactProvider(summarize: () => Response, answers: Response[], overflow = false) {
  const calls: Request[] = [];
  const provider = {
    complete: (_signal: AbortSignal | undefined, req: Request): Promise<Response> => {
      calls.push(req);
      if (req.system === SummarizerPrompt) {
        return Promise.resolve(summarize());
      }
      if (overflow) {
        overflow = false;
        return Promise.reject(new Error("llm: 400 Bad Request: context length exceeded"));
      }
      const r = answers.shift();
      if (r === undefined) return Promise.reject(new Error("no answer left"));
      return Promise.resolve(r);
    },
  };
  return { provider, calls };
}

// compactTestLoop builds a loop in compact mode with a small context window,
// so a few sizable history messages push the request past the fold
// threshold.
function compactTestLoop(provider: unknown, window: number, contextMode?: string): Loop {
  return newLoop(
    {
      systemCore: "You are a test agent.",
      priority: PriorityConversation,
      ...(contextMode !== undefined ? { contextMode } : {}),
    } as Config,
    newBuilder({ budget: window }),
    newQueue(provider as never, 1),
    new Dispatcher(),
  );
}

function stateOf(history: Message[]): Uint8Array {
  const cp: ConversationState = { history, scratchpad: null };
  return new TextEncoder().encode(JSON.stringify(cp));
}

describe("compact mode", () => {
  it("folds history near the window", async () => {
    const window = 1_000; // tokens
    const big = "x".repeat(900);
    const p = compactProvider(() => ({ text: "SUMMARY of the old part", toolCalls: null, stopReason: "", thinkingUsed: false, usage: { inputTokens: 0, outputTokens: 0 } }), [finalResp("done")]);
    const loop = compactTestLoop(p.provider, window, ContextModeCompact);
    // Seed history past the threshold: 4 × ~900-char messages.
    loop.loadState(
      stateOf([
        bigMsg("user", big),
        bigMsg("assistant", big),
        bigMsg("user", big),
        bigMsg("assistant", big),
      ]),
    );

    const answer = await loop.run(undefined, "continue please");
    expect(answer).toBe("done");

    // Some summarizer calls (chunked), then exactly one main call, last.
    let mainCalls = 0;
    let main: Request | undefined;
    for (const c of p.calls) {
      if (c.system === SummarizerPrompt) continue;
      mainCalls++;
      main = c;
    }
    expect(mainCalls).toBe(1); // summarize + answer
    expect(p.calls.length).toBeGreaterThanOrEqual(2);
    expect(main!.system).toContain("Conversation summary");
    expect(main!.system).toContain("SUMMARY of the old part");
    // The folded part is gone from the sent messages: only the kept tail plus
    // the new user message remain.
    for (const m of main!.messages ?? []) {
      expect(m.Text).not.toBe(big);
    }
    // State persists the summary.
    const state = new TextDecoder().decode(loop.saveState());
    expect(state).toContain("SUMMARY of the old part");
    expect(state).toContain('"compactions":1');
  });

  it("compacts on an overflow error and retries", async () => {
    const big = "y".repeat(900);
    const p = compactProvider(
      () => ({ text: "folded summary", toolCalls: null, stopReason: "", thinkingUsed: false, usage: { inputTokens: 0, outputTokens: 0 } }),
      [finalResp("recovered")],
      true, // the first main call overflows
    );
    const loop = compactTestLoop(p.provider, 1_000, ContextModeCompact);
    loop.loadState(stateOf([bigMsg("user", big), bigMsg("assistant", big)]));

    const answer = await loop.run(undefined, "go");
    expect(answer).toBe("recovered");

    let summarized = false;
    let mainCalls = 0;
    for (const c of p.calls) {
      if (c.system === SummarizerPrompt) summarized = true;
      else mainCalls++;
    }
    expect(summarized).toBe(true);
    expect(mainCalls).toBe(2); // failed + retried
  });

  it("trim mode never compacts", async () => {
    const big = "z".repeat(900);
    const p = compactProvider(
      () => {
        throw new Error("summarizer called in trim mode");
      },
      [finalResp("trimmed")],
    );
    const loop = compactTestLoop(p.provider, 1_000); // contextMode "" → trim
    loop.loadState(stateOf([bigMsg("user", big), bigMsg("assistant", big), bigMsg("user", big)]));
    await expect(loop.run(undefined, "go")).resolves.toBe("trimmed");
  });
});

// maybeWarnContext fires a notice when usage crosses contextWarnFraction of
// the budget and re-arms only after usage falls back below it, so a session
// that repeatedly brushes the ceiling is warned on each upward crossing.
describe("context-pressure warning", () => {
  function warnLoop(): { loop: Loop; notices: () => string[] } {
    const notices: string[] = [];
    const loop = newLoop(
      { systemCore: "t", priority: PriorityConversation },
      newBuilder({ budget: 1000 }),
      newQueue({ complete: async () => finalResp("ok") }, 1),
      new Dispatcher(),
    );
    void loop.setHooks({
      onNotice: (s: string) => {
        notices.push(s);
      },
    });
    return { loop, notices: () => notices };
  }

  it("warns once per upward crossing", () => {
    const budget = 1000;
    const warn = Math.floor(0.9 * budget) + 1; // safely over the threshold
    const below = budget / 2; // safely under

    const { loop, notices } = warnLoop();
    const rec = loop as unknown as { maybeWarnContext(used: number, budget: number): void; contextWarnLatched: boolean };

    // Below threshold: silent.
    rec.maybeWarnContext(below, budget);
    expect(notices()).toHaveLength(0);

    // Cross up: one notice, then latched silent while it stays high.
    rec.maybeWarnContext(warn, budget);
    rec.maybeWarnContext(warn, budget);
    expect(notices()).toHaveLength(1);

    // Drop below re-arms; crossing up again warns a second time.
    rec.maybeWarnContext(below, budget);
    rec.maybeWarnContext(warn, budget);
    expect(notices()).toHaveLength(2);

    // A zero budget must never warn or divide by zero.
    rec.contextWarnLatched = false;
    rec.maybeWarnContext(0, 0);
    expect(notices()).toHaveLength(2);
  });
});
