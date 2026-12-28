import { describe, expect, it } from "vitest";
import {
  newBoardCreateMsg,
  newBoardDeleteMsg,
  newBoardGetMsg,
  newBoardListMsg,
  newBoardUpdateMsg,
  newUserTurnMsg,
} from "./messages.js";
import { decodeRequest } from "./request.js";
import { ClientMsgTypes, Msg, TypeAttach, TypeHumanInputAnswer, TypePluginCall, TypeSessionStop, TypeSetPlanMode, TypeUserTurn, TypeWorkflowFail, TypeWorkflowStop } from "./types.js";

// The point of the typed requests is that a handler reads a struct carrying only
// its own fields, already populated.
describe("decodeRequest", () => {
  it("board_list", () => {
    const r = decodeRequest(newBoardListMsg("queued"));
    expect(r).toMatchObject({ status: "queued" });
  });

  it("board_get", () => {
    const r = decodeRequest(newBoardGetMsg("task_1"));
    expect(r).toMatchObject({ id: "task_1" });
  });

  it("board_create", () => {
    const r = decodeRequest(newBoardCreateMsg("T", "S", "researcher", 3, "conv-1"));
    expect(r).toMatchObject({ title: "T", spec: "S", role: "researcher", priority: 3, postedBy: "conv-1" });
  });

  it("board_update", () => {
    const r = decodeRequest(newBoardUpdateMsg("task_1", { status: "done" }));
    expect(r).toMatchObject({ id: "task_1" });
    expect((r as unknown as { patch: Record<string, unknown> }).patch["status"]).toBeDefined();
  });

  it("board_delete", () => {
    const r = decodeRequest(newBoardDeleteMsg("task_1"));
    expect(r).toMatchObject({ id: "task_1" });
  });

  it("user_turn", () => {
    const r = decodeRequest({ type: TypeUserTurn, agent_id: "a1", text: "hi", force_think: true });
    expect(r).toMatchObject({ agentID: "a1", text: "hi", forceThink: true });
  });

  it("attach", () => {
    const r = decodeRequest({ type: TypeAttach, agent_id: "a1" });
    expect(r).toMatchObject({ agentID: "a1" });
  });

  // The wire carries the mode in `text`; the struct names it mode.
  it("set_plan_mode", () => {
    const r = decodeRequest({ type: TypeSetPlanMode, agent_id: "a1", text: "plan-only" });
    expect(r).toMatchObject({ mode: "plan-only" });
  });

  it("session_stop --all and one", () => {
    const all = decodeRequest({ type: TypeSessionStop, text: "--all" });
    expect(all).toMatchObject({ all: true, agentID: "" });
    const one = decodeRequest({ type: TypeSessionStop, agent_id: "a1" });
    expect(one).toMatchObject({ all: false, agentID: "a1" });
  });

  it("workflow_fail --all and one", () => {
    const all = decodeRequest({ type: TypeWorkflowFail, text: "--all" });
    expect(all).toMatchObject({ all: true, id: "" });
    const one = decodeRequest({ type: TypeWorkflowFail, text: "wf-1" });
    expect(one).toMatchObject({ all: false, id: "wf-1" });
  });

  it("plugin_call", () => {
    const r = decodeRequest({ type: TypePluginCall, tool_name: "echo", tool_input: { v: 1 } });
    expect(r).toMatchObject({ tool: "echo" });
    expect((r as unknown as { args: unknown }).args).toEqual({ v: 1 });
  });

  it("human answer", () => {
    const r = decodeRequest({ type: TypeHumanInputAnswer, agent_id: "a1", request_id: "r1", answer: "yes" });
    expect(r).toMatchObject({ requestID: "r1", answer: "yes" });
  });

  it("status is a query", () => {
    const r = decodeRequest({ type: "status" });
    expect(r).toMatchObject({ kind: "status" });
  });

  it.each([
    { type: TypeAttach } as Msg,
    { type: TypeUserTurn, agent_id: "a1" } as Msg,
    { type: TypeWorkflowStop } as Msg,
    { type: TypePluginCall } as Msg,
  ])("rejects the incomplete message %s", (m) => {
    expect(() => decodeRequest(m)).toThrow();
  });

  it("rejects an unknown type", () => {
    expect(() => decodeRequest({ type: "not_a_type" })).toThrow();
  });

  // Every client-sendable type must decode to some request.
  it("decodes every client message type", () => {
    const fill: Record<string, Partial<Msg>> = {
      attach: { agent_id: "a1" },
      context: { agent_id: "a1" },
      user_turn: { agent_id: "a1", text: "hi" },
      set_plan_mode: { agent_id: "a1", text: "off" },
      session_stop: { agent_id: "a1" },
      session_delete: { agent_id: "a1" },
      session_rename: { agent_id: "a1", name: "Weekly review" },
      process_show: { agent_id: "s1" },
      process_control: { agent_id: "s1", text: "stop" },
      process_update: { agent_id: "p1", text: '{"tool":"reflect"}' },
      process_send: { agent_id: "s1", text: "hello" },
      tool_call: { tool_name: "echo" },
      tool_delete: { tool_name: "echo" },
      tool_versions: { tool_name: "echo" },
      wasm_tools: { text: '{"op":"list","hash":"","input":""}' },
      tool_restore: { tool_name: "echo", text: "2" },
      workflow_stop: { text: "wf-1" },
      workflow_fail: { text: "wf-1" },
      plugin_call: { tool_name: "echo" },
      human_input_answer: { agent_id: "a1", request_id: "r1" },
      grants_decide: { request_id: "cr1", text: "approve" },
      goal_create: { text: "watch the repo" },
      goal_delete: { text: "g1" },
      goal_set_status: { id: "g1", text: "paused" },
      skill_get: { text: "triage" },
      memory_get: { text: "self/identity" },
      memory_list: {},
      backup: {},
      workspace: { text: "list" },
      database: { text: "tables" },
      session_history: { agent_id: "a1" },
      session_events: { agent_id: "a1", turn: -1 },
      watch: { agent_id: "a1" },
      journal_follow: { after: 7, limit: 10 },
      turn_cancel: { agent_id: "a1" },
      agent_list: {},
      agent_get: { id: "agent_1" },
      agent_create: { text: '{"name":"x"}' },
      agent_update: { id: "agent_1", text: "{}" },
      agent_delete: { id: "agent_1" },
      agent_run: { id: "agent_1" },
      agent_export: { id: "agent_1" },
      agent_import: { text: '{"tar_base64":""}' },
      agent_approve: { id: "agent_1" },
      agent_loop_get: { id: "agent_1" },
      agent_loop_adopt: { id: "agent_1", text: '{"blob_base64":"aGVsbG8=","host_abi":1}' },
      agent_loop_rollback: { id: "agent_1" },
      agent_loop_write: { id: "agent_1", text: '{"source":"export const loop = {};"}' },
      agent_worker_register: { agent_id: "w1", role: "executor", pid: 4242 },
      worker_event: { event: { type: "tool_start" } },
      worker_result: { id: "task_1", text: "done", status: "done" },
      worker_token: { agent_id: "w1", role: "executor", timeout_seconds: 60 },
      worker_token_validate: { text: "raw-token" },
      worker_ask: { question: "ok?", options: ["yes", "no"] },
      index_turn: { agent_id: "a1", text: '{"seq":3,"result":"hi"}' },
      plugin_install: { text: '{"files":{"p.toml":""}}' },
      skill_create: { text: '{"name":"s","content":"c"}' },
      skill_update: { id: "s", text: '{"content":"c2"}' },
      skill_delete: { id: "s" },
      memory_set: { text: '{"key":"k","value":"v"}' },
      memory_delete: { text: "k" },
      config: {},
      self_model: {},
    };
    for (const mt of ClientMsgTypes) {
      const m = { ...(fill[mt] ?? {}), type: mt } as Msg;
      expect(() => decodeRequest(m), `type ${mt} does not decode`).not.toThrow();
    }
  });

  // R-PROTO.1: the bytes are a flat object — no nested payload.
  it("keeps the wire shape unchanged", () => {
    const raw = JSON.parse(JSON.stringify(newUserTurnMsg("a1", "hello"))) as Record<string, unknown>;
    for (const k of ["type", "agent_id", "text"]) {
      expect(raw[k]).toBeDefined();
    }
    expect(raw["payload"]).toBeUndefined();
  });
});
