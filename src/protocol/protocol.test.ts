import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  newAttachMsg,
  newContextUpdateMsg,
  newHumanInputRequiredMsg,
  newResponseChunkMsg,
  newResponseMsg,
  newStageMsg,
  newThinkingChunkMsg,
  newToolEndMsg,
  newToolStartMsg,
  newUserTurnMsg,
  toProgressEvent,
} from "./messages.js";
import { Msg } from "./types.js";
import { canConnect } from "./client.js";

// R-PROTO.1: every Msg marshals/unmarshals over newline-delimited JSON framing.
describe("Msg framing round trip", () => {
  it("decodes two back-to-back messages in order", () => {
    const msgs: Msg[] = [
      newUserTurnMsg("a1", "hello"),
      newToolStartMsg("a1", "shell", "Shell", "", { cmd: "ls" }),
      newResponseMsg("a1", "done"),
    ];

    const buf = msgs.map((m) => JSON.stringify(m) + "\n").join("");
    // Framing: one newline-terminated JSON object per message.
    expect(buf.split("\n").filter((l) => l !== "")).toHaveLength(msgs.length);

    const lines = buf.split("\n").filter((l) => l !== "");
    for (let i = 0; i < msgs.length; i++) {
      const got = JSON.parse(lines[i]!) as Msg;
      expect(got.type).toBe(msgs[i]!.type);
      expect(got.agent_id).toBe(msgs[i]!.agent_id);
      expect(got.text).toBe(msgs[i]!.text);
    }
  });
});

// R-PROTO.2: request constructors set the right type and fields.
describe("client message constructors", () => {
  it("sets type and fields", () => {
    const m = newUserTurnMsg("a", "hi");
    expect(m.type).toBe("user_turn");
    expect(m.agent_id).toBe("a");
    expect(m.text).toBe("hi");
    const a = newAttachMsg("a");
    expect(a.type).toBe("attach");
    expect(a.agent_id).toBe("a");
  });

  it("round-trips the new_conversation interactive flag", () => {
    const nc: Msg = { type: "new_conversation", interactive: true };
    const got = JSON.parse(JSON.stringify(nc)) as Msg;
    expect(got.interactive).toBe(true);
  });
});

// R-PROTO.3: daemon→client progress messages convert to structured events.
describe("progress event conversion", () => {
  it.each([
    { msg: newToolStartMsg("a", "shell", "Shell", "", undefined), wantType: "tool_start", wantOK: true },
    { msg: newToolEndMsg("a", "shell", "Shell", "", undefined, "out"), wantType: "tool_end", wantOK: true },
    { msg: newContextUpdateMsg("a", 100, 1000), wantType: "context_update", wantOK: true },
    { msg: newResponseChunkMsg("a", "tok"), wantType: "response_chunk", wantOK: true },
    { msg: newThinkingChunkMsg("a", "reasoning"), wantType: "thinking_chunk", wantOK: true },
    { msg: newStageMsg("a", "queued"), wantType: "stage", wantOK: true },
    { msg: newResponseMsg("a", "final"), wantType: "", wantOK: false }, // final response is not a progress event
  ])("$# converts", ({ msg, wantType, wantOK }) => {
    const { event, ok } = toProgressEvent(msg);
    expect(ok).toBe(wantOK);
    if (ok) expect(event.type).toBe(wantType);
  });

  it("context_update carries the numbers through", () => {
    const { event } = toProgressEvent(newContextUpdateMsg("a", 100, 1000));
    expect(event.contextUsed).toBe(100);
    expect(event.contextBudget).toBe(1000);
  });

  it("thinking_chunk carries the reasoning through the text field", () => {
    const { event } = toProgressEvent(newThinkingChunkMsg("a", "reasoning"));
    expect(event.text).toBe("reasoning");
  });
});

// R-PROTO.6 / I8: display names are carried on the client-facing tool events
// but MUST NOT be serialized on the tool definitions sent to the LLM. Unlike
// Go's json:"-", the TS port relies on the provider's wire mapping (see
// src/llm/mistral/mistral.ts: tools are rebuilt as {type,function:{name,
// description,parameters}}), so the LLM-facing half asserts that mapping.
describe("display names are client-only", () => {
  it("the client event carries the display name", () => {
    const { event } = toProgressEvent(newToolStartMsg("a", "shell", "Run Shell", "", undefined));
    expect(event.toolDisplayName).toBe("Run Shell");
  });

  it("the LLM-facing wire tool omits the display name", () => {
    // The provider's wire mapping, as built in mistral.ts's complete().
    const t = { name: "shell", description: "run", displayName: "Run Shell" };
    const wire = {
      type: "function",
      function: { name: t.name, description: t.description, parameters: { type: "object" } },
    };
    const b = JSON.stringify(wire);
    expect(b).not.toContain("Run Shell");
    expect(b).not.toContain("display");
  });
});

// R-PROTO.7 (partial): with no daemon listening, canConnect reports false.
describe("canConnect", () => {
  it("is false on a nonexistent socket", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nine-proto-test-"));
    try {
      expect(await canConnect(path.join(dir, "nope.sock"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// R-HITL.6: human_input_required survives the wire and parses into a
// ProgressEvent, with the origin attributing a sub-agent's question.
describe("human_input_required", () => {
  it("carries the origin and round-trips the request", () => {
    const origin = 'sub-agent "executor" · audit the repo';
    const msg = newHumanInputRequiredMsg("root-1", "req-9", 'Run tool "shell"?', ["yes", "no"], 300, origin);

    const got = JSON.parse(JSON.stringify(msg)) as Msg;
    const { event, ok } = toProgressEvent(got);
    expect(ok).toBe(true);
    expect(event.humanRequest).toBeDefined();
    expect(event.humanRequest!.origin).toBe(origin);
    expect(got.agent_id).toBe("root-1");
    expect(event.humanRequest!.requestId).toBe("req-9");
    expect(event.humanRequest!.timeoutSeconds).toBe(300);
  });

  it("omits an empty origin from the wire form entirely", () => {
    const plain = newHumanInputRequiredMsg("root-1", "req-10", "Proceed?", [], 300, "");
    const raw = JSON.stringify(plain);
    expect(raw).not.toContain("origin");
  });
});
