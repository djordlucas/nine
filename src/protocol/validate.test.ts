import { describe, expect, it } from "vitest";
import {
  newAttachMsg,
  newContextMsg,
  newHumanInputAnswerMsg,
  newPluginCallMsg,
  newQueryMsg,
  newSessionStopMsg,
  newSetPlanModeMsg,
  newUserTurnMsg,
  newWorkflowFailMsg,
  newWorkflowStopMsg,
} from "./messages.js";
import { ClientMsgTypes, Msg, TypeAttach, TypeContext, TypeHumanInputAnswer, TypePluginCall, TypeSessionStop, TypeSetPlanMode, TypeUserTurn, TypeWorkflowFail, TypeWorkflowStop } from "./types.js";
import { specifiedClientMsgTypes, validateClient } from "./validate.js";

// MsgType is a named string type, so it must encode exactly as the bare string
// literal it replaced — the point of the type is compile-time safety, not a
// wire change.
describe("MsgType wire encoding", () => {
  it("encodes as a plain JSON string", () => {
    const raw = JSON.parse(JSON.stringify(newUserTurnMsg("a1", "hello"))) as Record<string, unknown>;
    expect(raw["type"]).toBe("user_turn");
  });

  it("decodes a bare JSON string written by an older client", () => {
    const m = JSON.parse('{"type":"user_turn","agent_id":"a1","text":"hi"}') as Msg;
    expect(m.type).toBe(TypeUserTurn);
    expect(m.agent_id).toBe("a1");
    expect(m.text).toBe("hi");
  });

  it("keeps every client message type distinct", () => {
    const seen = new Set<string>();
    for (const mt of ClientMsgTypes) {
      expect(mt).not.toBe("");
      expect(seen.has(mt)).toBe(false);
      seen.add(mt);
    }
    expect(ClientMsgTypes.length).toBeGreaterThan(0);
  });
});

describe("validateClient", () => {
  it.each([
    { name: "attach with no agent", msg: { type: TypeAttach }, want: "agent_id" },
    { name: "context with no agent", msg: { type: TypeContext }, want: "agent_id" },
    { name: "user_turn with no agent", msg: { type: TypeUserTurn, text: "hi" }, want: "agent_id" },
    { name: "user_turn with no text", msg: { type: TypeUserTurn, agent_id: "a1" }, want: "text" },
    { name: "user_turn with neither", msg: { type: TypeUserTurn }, want: "agent_id and text" },
    { name: "set_plan_mode with no mode", msg: { type: TypeSetPlanMode, agent_id: "a1" }, want: "text" },
    { name: "workflow_stop with no id", msg: { type: TypeWorkflowStop }, want: "text" },
    { name: "workflow_fail with no id", msg: { type: TypeWorkflowFail }, want: "text" },
    { name: "session_stop with neither", msg: { type: TypeSessionStop }, want: "--all" },
    { name: "plugin_call with no tool", msg: { type: TypePluginCall }, want: "tool_name" },
    { name: "human answer with no request", msg: { type: TypeHumanInputAnswer, agent_id: "a1" }, want: "request_id" },
  ])("rejects $name, naming the field and the type", ({ msg, want }) => {
    const err = validateClient(msg as Msg);
    expect(err).not.toBeNull();
    expect(err!.message).toContain(want);
    expect(err!.message).toContain(String((msg as Msg).type));
  });

  it("accepts every well-formed message", () => {
    const cases: Msg[] = [
      { type: "new_conversation" },
      { type: "new_conversation", interactive: true },
      { type: TypeAttach, agent_id: "a1" },
      { type: TypeContext, agent_id: "a1" },
      { type: TypeUserTurn, agent_id: "a1", text: "hello" },
      { type: TypeSetPlanMode, agent_id: "a1", text: "plan-only" },
      { type: TypeWorkflowStop, text: "wf-1" },
      { type: TypeWorkflowFail, text: "--all" },
      { type: TypeSessionStop, agent_id: "a1" },
      { type: TypePluginCall, tool_name: "echo" },
      { type: TypeHumanInputAnswer, agent_id: "a1", request_id: "r1", answer: "yes" },
      { type: "status" },
      { type: "list_goals" },
      { type: "list_workflows" },
      { type: "list_tools" },
      { type: "plugins_list" },
      { type: "tools_reload" },
    ];
    for (const m of cases) {
      expect(validateClient(m)).toBeNull();
    }
  });

  it("session_stop accepts either legal shape but not an arbitrary text", () => {
    expect(validateClient({ type: TypeSessionStop, agent_id: "a1" })).toBeNull();
    expect(validateClient({ type: TypeSessionStop, text: "--all" })).toBeNull();
    expect(validateClient({ type: TypeSessionStop, text: "some-session" })).not.toBeNull();
  });

  it("ignores types the daemon does not route", () => {
    expect(validateClient({ type: "not_a_real_type" })).toBeNull();
  });

  it("accepts everything the client constructors produce", () => {
    const cases: Msg[] = [
      newAttachMsg("a1"),
      newContextMsg("a1"),
      newUserTurnMsg("a1", "hello"),
      newSetPlanModeMsg("a1", "plan-only"),
      newWorkflowStopMsg("wf-1"),
      newWorkflowFailMsg("wf-1"),
      newSessionStopMsg("a1", false),
      newSessionStopMsg("", true),
      newPluginCallMsg("echo", undefined),
      newHumanInputAnswerMsg("a1", "r1", "yes"),
      newQueryMsg("status"),
      newQueryMsg("list_goals"),
    ];
    for (const m of cases) {
      expect(validateClient(m)).toBeNull();
    }
  });

  it("the spec map covers only client types", () => {
    const client = new Set(ClientMsgTypes);
    for (const mt of specifiedClientMsgTypes()) {
      expect(client.has(mt)).toBe(true);
    }
  });
});
