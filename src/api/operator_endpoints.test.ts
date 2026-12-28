import { describe, expect, it } from "vitest";
import {
  newAgentErrorMsg,
  newDoneMsg,
  newHistoryUserMsg,
  newResponseChunkMsg,
  newResponseMsg,
  newTextMsg,
  newThinkingChunkMsg,
  newToolEndMsg,
  newToolStartMsg,
} from "../protocol/messages.js";
import {
  ConflictPrefix,
  TypeGoalCreate,
  TypeGoalDelete,
  TypeGoalSetStatus,
  TypeListSkills,
  TypeListTools,
  TypeMemoryGet,
  TypeMemoryList,
  TypeProcessControl,
  TypeProcessUpdate,
  TypeProcessList,
  TypeProcessSend,
  TypeProcessShow,
  TypeSessionEvents,
  TypeSessionHistory,
  TypeSetPlanMode,
  TypeSkillGet,
  TypeToolDelete,
  TypeToolRestore,
  TypeToolVersions,
  TypeToolsList,
  TypeTurnCancel,
  TypeWatch,
  type Msg,
} from "../protocol/types.js";
import { apiServerAt, doReq, errReply, scriptedDaemon, textReply } from "./helpers.test.js";

// Port of internal/api/operator_endpoints_test.go: the endpoints that used to
// answer 501, each running the real router against a scripted daemon on a real
// socket, so what is tested is the HTTP mapping of the replies the daemon
// actually sends.

// journal is one session's journal for trace and replay, shaped as the daemon
// writes it.
function journal(): unknown[] {
  const ts = "2026-01-02T03:04:05Z";
  const ev = (seq: number, turn: number, typ: string, span: string, parent: string, payload: string) => ({
    seq,
    agent_id: "abc",
    turn,
    type: typ,
    span_id: span,
    parent_span_id: parent,
    ts,
    payload: JSON.parse(payload),
  });
  return [
    ev(1, 2, "turn_start", "t2", "", `{"input":"fetch it","trigger":"user"}`),
    ev(2, 2, "llm_request", "t2.llm1", "t2", `{"system":"sys","messages":[{"Role":"user","Text":"fetch it"}],"tool_names":["fetch"],"tokens_used":120,"budget":1000,"llm_call_n":1}`),
    ev(3, 2, "llm_response", "t2.llm1", "t2", `{"text":"","tool_calls":[{"Name":"fetch","Input":{"url":"https://x"}}],"stop_reason":"tool_use","llm_call_n":1,"input_tokens":130,"output_tokens":9}`),
    ev(4, 2, "tool_start", "t2.tool1", "t2.llm1", `{"name":"fetch","input":{"url":"https://x"}}`),
    ev(5, 2, "tool_http", "t2.tool1.http", "t2.tool1", `{"tool":"fetch","method":"GET","host":"x","url":"https://x","status":200,"bytes":5,"duration_ms":3}`),
    ev(6, 2, "tool_end", "t2.tool1", "t2.llm1", `{"name":"fetch","output":"hello","duration_ms":4,"attempts":1}`),
    ev(7, 2, "sub_agent_start", "sub-1", "t2", `{"sub_id":"sub-1","task":"summarise","role":"researcher"}`),
    ev(8, 2, "sub_agent_end", "sub-1", "t2", `{"sub_id":"sub-1","status":"done"}`),
    ev(9, 2, "turn_end", "t2", "", `{"result":"got hello","tool_count":1,"duration_ms":50}`),
    // Journaled outside any turn; trace must not count turn 0 as a turn.
    ev(10, 0, "supervisor", "", "", `{"kind":"agent_completes","agent_id":"abc"}`),
  ];
}

describe("history", () => {
  it("maps the transcript and pages", async () => {
    const sock = scriptedDaemon((m) => {
      if (m.type !== TypeSessionHistory || m.agent_id !== "abc") {
        return errReply(`unexpected ${m.type}`);
      }
      const user = { ...newHistoryUserMsg("abc", "hi"), turn: 1, timestamp: 1700000000000 };
      const tool = { ...newToolEndMsg("abc", "fetch", "", "", { url: "https://x" }, "hello"), turn: 1 };
      const resp = { ...newResponseMsg("abc", "hello back"), turn: 1 };
      return textReply(TypeSessionHistory, [user, tool, resp]);
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "GET", "/api/v1/conversations/abc/history?limit=2");
    expect(w.status).toBe(200);
    const got = w.json() as {
      data: Array<{ type: string; text: string; tool_name: string; tool_input: unknown; tool_output: string; timestamp: string; turn_number: number }>;
      pagination: { total: number; has_more: boolean };
    };
    expect(got.data).toHaveLength(2);
    expect(got.pagination.total).toBe(3);
    expect(got.pagination.has_more).toBe(true);

    const d0 = got.data[0]!;
    expect(d0.type).toBe("user_turn");
    expect(d0.text).toBe("hi");
    expect(d0.turn_number).toBe(1);
    expect(d0.timestamp).not.toBe("");

    const d1 = got.data[1]!;
    expect(d1.type).toBe("tool_end");
    expect(d1.tool_name).toBe("fetch");
    expect(d1.tool_output).toBe("hello");
    expect(d1.tool_input).toEqual({ url: "https://x" });
  });

  it("maps an unknown conversation to 404", async () => {
    const sock = scriptedDaemon(() => errReply("session nope not found"));
    const base = await apiServerAt(sock);
    const w = await doReq(base, "GET", "/api/v1/conversations/nope/history");
    expect(w.status).toBe(404);
  });
});

describe("trace", () => {
  it("nests sub-agents when asked", async () => {
    const asked: Msg[] = [];
    const sock = scriptedDaemon((m) => {
      asked.push(m);
      switch (m.agent_id) {
        case "abc":
          return textReply(TypeSessionEvents, journal());
        case "sub-1":
          return textReply(TypeSessionEvents, [
            { seq: 1, agent_id: "sub-1", turn: 1, type: "turn_start", payload: { input: "summarise" } },
          ]);
        default:
          return errReply(`session ${m.agent_id} not found`);
      }
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "GET", "/api/v1/conversations/abc/trace?turn=2&sub_agents=true");
    expect(w.status).toBe(200);
    expect(asked[0]!.turn).toBe(2);
    const got = w.json() as {
      agent_id: string;
      turns: number;
      events: Array<{ seq: number; type: string; payload: unknown }>;
      sub_agents: Array<{ agent_id: string; parent_agent_id: string; spawned_at_seq: number; events: Array<{ type: string }> }>;
    };
    expect(got.agent_id).toBe("abc");
    expect(got.turns).toBe(1);
    expect(got.events).toHaveLength(journal().length);
    expect(got.events[0]!.payload).toEqual({ input: "fetch it", trigger: "user" });
    expect(got.sub_agents).toHaveLength(1);
    const sa = got.sub_agents[0]!;
    expect(sa.agent_id).toBe("sub-1");
    expect(sa.parent_agent_id).toBe("abc");
    expect(sa.spawned_at_seq).toBe(7);
    expect(sa.events).toHaveLength(1);

    // Without sub_agents there is no sub-agent list and no second read.
    asked.length = 0;
    const plain = await doReq(base, "GET", "/api/v1/conversations/abc/trace");
    expect(plain.status).toBe(200);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.turn ?? 0).toBe(0);
  });
});

describe("replay", () => {
  it("reconstructs the turn", async () => {
    const sock = scriptedDaemon((m) => {
      if (m.turn === 2) {
        return textReply(TypeSessionEvents, journal());
      }
      return textReply(TypeSessionEvents, []);
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "POST", "/api/v1/conversations/abc/replay", `{"turn":2}`);
    expect(w.status).toBe(200);
    const got = w.json() as {
      turn: number;
      trigger: string;
      input: string;
      llm_calls: Array<{ n: number; message_count: number; tokens_used: number; input_tokens: number; stop_reason: string; tool_calls: Array<{ name: string }> }>;
      tool_calls: Array<{ name: string; input: unknown; output: string; http: Array<{ method: string; status: number }> }>;
      sub_agents: Array<{ id: string; task: string; status: string }>;
      result: { text: string; tool_count: number };
    };
    expect(got.turn).toBe(2);
    expect(got.trigger).toBe("user");
    expect(got.input).toBe("fetch it");

    expect(got.llm_calls).toHaveLength(1);
    const c = got.llm_calls[0]!;
    expect(c.n).toBe(1);
    expect(c.message_count).toBe(1);
    expect(c.tokens_used).toBe(120);
    expect(c.input_tokens).toBe(130);
    expect(c.stop_reason).toBe("tool_use");
    expect(c.tool_calls).toHaveLength(1);
    expect(c.tool_calls[0]!.name).toBe("fetch");

    expect(got.tool_calls).toHaveLength(1);
    const tc = got.tool_calls[0]!;
    expect(tc.name).toBe("fetch");
    expect(tc.output).toBe("hello");
    expect(tc.input).toEqual({ url: "https://x" });
    expect(tc.http).toHaveLength(1);
    expect(tc.http[0]!.status).toBe(200);

    expect(got.sub_agents).toHaveLength(1);
    expect(got.sub_agents[0]!.task).toBe("summarise");
    expect(got.sub_agents[0]!.status).toBe("done");

    expect(got.result.text).toBe("got hello");
    expect(got.result.tool_count).toBe(1);

    const missing = await doReq(base, "POST", "/api/v1/conversations/abc/replay", `{"turn":9}`);
    expect(missing.status).toBe(404);
    const none = await doReq(base, "POST", "/api/v1/conversations/abc/replay", `{}`);
    expect(none.status).toBe(400);
  });
});

describe("create goal", () => {
  it("maps the daemon's result and refuses bad requests", async () => {
    let asked: Msg | undefined;
    const sock = scriptedDaemon((m) => {
      asked = m;
      if (m.id === "missing") {
        return errReply("parent goal missing not found");
      }
      return textReply(TypeGoalCreate, {
        goal: {
          id: "g1",
          description: "watch the repo",
          status: "active",
          parent_type: "operator",
          subtree: null,
          created_at: "2026-01-02T03:04:05.000000Z",
          updated_at: "2026-01-02T03:04:05.000000Z",
        },
        pursue_session: "spawned",
      });
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "POST", "/api/v1/goals", `{"description":"watch the repo"}`);
    expect(w.status).toBe(201);
    expect(asked!.type).toBe(TypeGoalCreate);
    expect(asked!.text).toBe("watch the repo");
    expect(asked!.id ?? "").toBe("");
    const got = w.json() as { goal: { id: string }; pursue_session: string; session_id: string };
    expect(got.goal.id).toBe("g1");
    expect(got.pursue_session).toBe("spawned");
    expect(got.session_id).toBe("g1");

    const missingParent = await doReq(base, "POST", "/api/v1/goals", `{"description":"x","parent_id":"missing"}`);
    expect(missingParent.status).toBe(404);
    const empty = await doReq(base, "POST", "/api/v1/goals", `{"description":""}`);
    expect(empty.status).toBe(400);

    // A recurring goal's schedule reaches the daemon; a bad one, or one on a
    // sub-goal, is refused before it.
    const scheduled = await doReq(base, "POST", "/api/v1/goals", `{"description":"news","schedule":"24h"}`);
    expect(scheduled.status).toBe(201);
    expect(asked!.schedule).toBe("24h");
    for (const body of [`{"description":"news","schedule":"daily"}`, `{"description":"x","schedule":"24h","parent_id":"g1"}`]) {
      asked = { type: "" } as Msg;
      const w2 = await doReq(base, "POST", "/api/v1/goals", body);
      expect(w2.status, body).toBe(400);
      expect(asked!.type, body).toBe("");
    }
  });
});

describe("delete goal", () => {
  it("maps deleted, conflict and unknown", async () => {
    const sock = scriptedDaemon((m) => {
      switch (m.text) {
        case "g1":
          return textReply(TypeGoalDelete, { deleted: ["g1", "g2"], session_stopped: true });
        case "cfg":
          return errReply(`${ConflictPrefix}goal cfg is declared by an [[agent]] block in nine.toml`);
        default:
          return errReply(`goal ${m.text} not found`);
      }
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "DELETE", "/api/v1/goals/g1");
    expect(w.status).toBe(200);
    const got = w.json() as { id: string; deleted: string[]; session_stopped: boolean };
    expect(got.id).toBe("g1");
    expect(got.deleted).toHaveLength(2);
    expect(got.session_stopped).toBe(true);

    const conflict = await doReq(base, "DELETE", "/api/v1/goals/cfg");
    expect(conflict.status).toBe(409);
    const e = conflict.json() as { error: { code: string; message: string } };
    expect(e.error.code).toBe("conflict");
    expect(e.error.message.startsWith(ConflictPrefix)).toBe(false);
    expect(e.error.message).toContain("nine.toml");

    const missing = await doReq(base, "DELETE", "/api/v1/goals/nope");
    expect(missing.status).toBe(404);
  });
});

describe("set goal status", () => {
  it("round-trips and refuses an unknown status", async () => {
    let asked: Msg | undefined;
    const sock = scriptedDaemon((m) => {
      asked = m;
      if (m.id !== "g1") {
        return errReply(`goal ${m.id} not found`);
      }
      return [newTextMsg(TypeGoalSetStatus, `{"id":"g1","description":"watch","status":"${m.text}","parent_type":"operator"}`)];
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "POST", "/api/v1/goals/g1/status", `{"status":"paused"}`);
    expect(w.status).toBe(200);
    expect(asked!.type).toBe(TypeGoalSetStatus);
    expect(asked!.id).toBe("g1");
    expect(asked!.text).toBe("paused");
    const got = w.json() as { id: string; status: string };
    expect(got.id).toBe("g1");
    expect(got.status).toBe("paused");

    const missing = await doReq(base, "POST", "/api/v1/goals/nope/status", `{"status":"active"}`);
    expect(missing.status).toBe(404);
    const bad = await doReq(base, "POST", "/api/v1/goals/g1/status", `{"status":"sleeping"}`);
    expect(bad.status).toBe(400);
  });
});

describe("tool roster", () => {
  it("lists core and plugin tools with schemas", async () => {
    const sock = scriptedDaemon((m) => {
      switch (m.type) {
        case TypeListTools:
          return textReply(TypeListTools, [
            { plugin: "core", name: "read_file", description: "read", input_schema: { type: "object" } },
            { plugin: "shell", name: "shell", description: "run" },
          ]);
        case TypeToolsList:
          return textReply(TypeToolsList, []);
        default:
          return errReply(`unexpected ${m.type}`);
      }
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "GET", "/api/v1/tools");
    expect(w.status).toBe(200);
    const got = w.json() as { data: Array<{ name: string; kind: string; input_schema: unknown }> };
    const kinds = new Map(got.data.map((d) => [d.name, d.kind]));
    expect(kinds.get("read_file")).toBe("core");
    expect(kinds.get("shell")).toBe("plugin");
    const readFile = got.data.find((d) => d.name === "read_file")!;
    expect(readFile.input_schema).toBeDefined();

    const missing = await doReq(base, "GET", "/api/v1/tools/broken");
    expect(missing.status).toBe(404);
  });
});

describe("skills", () => {
  it("gets one skill and lists them", async () => {
    const sock = scriptedDaemon((m) => {
      if (m.text !== "triage") {
        return errReply(`skill ${m.text} not found`);
      }
      return textReply(TypeSkillGet, {
        name: "triage",
        description: "sort",
        tags: ["ops"],
        source: "user",
        content: "# Triage",
      });
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "GET", "/api/v1/skills/triage");
    expect(w.status).toBe(200);
    const got = w.json() as { name: string; source: string; content: string };
    expect(got.name).toBe("triage");
    expect(got.source).toBe("user");
    expect(got.content).toBe("# Triage");

    const missing = await doReq(base, "GET", "/api/v1/skills/nope");
    expect(missing.status).toBe(404);
  });

  it("lists with pagination and preserves tag nulls", async () => {
    const sock = scriptedDaemon(() =>
      textReply(TypeListSkills, {
        skills: [
          { name: "a", description: "first", tags: ["x"], source: "builtin" },
          { name: "b", source: "agent" },
        ],
      }),
    );
    const base = await apiServerAt(sock);

    const w = await doReq(base, "GET", "/api/v1/skills");
    expect(w.status).toBe(200);
    const got = w.json() as {
      data: Array<{ name: string; tags: string[] | null; source: string }>;
      pagination: { total: number };
    };
    expect(got.pagination.total).toBe(2);
    expect(got.data[0]!.name).toBe("a");
    expect(got.data[1]!.source).toBe("agent");
    expect(got.data[1]!.tags ?? null).toEqual([]);
  });
});

describe("the event stream", () => {
  it("forwards the watch feed and drops undeclared types", async () => {
    const sock = scriptedDaemon((m) => {
      if (m.type !== TypeWatch) {
        return errReply("unexpected");
      }
      if (m.agent_id !== "abc") {
        return errReply(`conversation ${m.agent_id} not found`);
      }
      return [
        { type: TypeWatch, agent_id: "abc" } as Msg,
        newToolStartMsg("abc", "fetch", "", "", { url: "https://x" }),
        newThinkingChunkMsg("abc", "hmm"),
        { type: "set_name", agent_id: "abc", text: "x" } as Msg, // not declared: skipped
        newResponseChunkMsg("abc", "hel"),
        newResponseMsg("abc", "hello"),
        newDoneMsg("abc"),
      ];
    });
    const base = await apiServerAt(sock);

    const unknown = await fetch(`${base}/api/v1/conversations/nope/messages/stream`);
    expect(unknown.status).toBe(404);
    await unknown.body?.cancel();

    const resp = await fetch(`${base}/api/v1/conversations/abc/messages/stream`);
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toBe("text/event-stream");

    const reader = resp.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const names: string[] = [];
    let event = "";
    let response = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.startsWith("event: ")) {
          event = line.slice("event: ".length);
          names.push(event);
        } else if (line.startsWith("data: ") && event === "response") {
          response = (JSON.parse(line.slice("data: ".length)) as { text: string }).text;
        }
      }
      if (names.includes("done")) break;
    }
    await reader.cancel();

    expect(names).toEqual(["connected", "tool_start", "thinking_chunk", "response_chunk", "response", "done"]);
    expect(response).toBe("hello");
  });
});

describe("delete tool", () => {
  it("maps deleted, refused, unknown and tool-writing-off", async () => {
    const sock = scriptedDaemon((m) => {
      if (m.type !== TypeToolDelete) {
        return errReply(`unexpected ${m.type}`);
      }
      switch (m.tool_name) {
        case "mine":
          return [newTextMsg(TypeToolDelete, `deleted tool "mine"`)];
        case "read_file":
          return errReply(`tool "read_file" is built into Nine and cannot be deleted`);
        case "off":
          return errReply("tool writing is off here ([tools.agent]), so there are no tools Nine wrote to delete");
        default:
          return errReply(`no tool named "${m.tool_name}" that Nine wrote: not found`);
      }
    });
    const base = await apiServerAt(sock);

    const cases: Array<[string, number]> = [
      ["mine", 200],
      ["read_file", 403],
      ["nope", 404],
      ["off", 400],
    ];
    for (const [name, want] of cases) {
      const w = await doReq(base, "DELETE", `/api/v1/tools/${name}`);
      expect(w.status, name).toBe(want);
    }

    const ok = await doReq(base, "DELETE", "/api/v1/tools/mine");
    const got = ok.json() as { name: string; message: string };
    expect(got.name).toBe("mine");
    expect(got.message).toContain("deleted");
  });
});

describe("process endpoints", () => {
  it("maps the roster, control and messages", async () => {
    const digest = {
      id: "digest",
      tool: "pursue",
      mode: "live",
      state: "stopped",
      stopped_by: "budget",
      trigger: "every 5m0s",
      session: "digest",
      budget_turns: 200,
      budget_turns_per_day: 200,
      budget_tokens: 5000,
      budget_tokens_per_day: 2000000,
      budget_resets_at: "2026-10-08T07:00:00Z",
      recent: [{ at: "2026-10-07T07:00:00Z", outcome: "paused", detail: "budget spent" }],
    };
    const unknown = (id: string) => errReply(`no such process: "${id}" (process_list shows them)`);
    const sock = scriptedDaemon((m) => {
      switch (m.type) {
        case TypeProcessList:
          return textReply(TypeProcessList, [digest]);
        case TypeProcessShow:
          if (m.agent_id !== "digest") return unknown(m.agent_id ?? "");
          return textReply(TypeProcessShow, digest);
        case TypeProcessControl:
          switch (m.agent_id) {
            case "digest":
              return [newTextMsg(TypeProcessControl, `digest ${m.text}ed`)];
            case "busy":
              return errReply("process busy not started: 14 processes are running, the maximum on this instance ([processes] max_running)");
            default:
              return unknown(m.agent_id ?? "");
          }
        case TypeProcessUpdate: {
          if (m.agent_id !== "digest") return unknown(m.agent_id ?? "");
          const body = JSON.parse(m.text ?? "{}") as { every?: string };
          if (body.every === "not-a-duration") return errReply("every \"not-a-duration\" is not a duration");
          return [newTextMsg(TypeProcessUpdate, "digest: tool watcher, every 10s, schedule \"\"")];
        }
        case TypeProcessSend:
          if (m.agent_id === "busy") {
            return errReply("process busy is busy with a trigger and did not take the message; send it again later");
          }
          if (m.agent_id !== "digest" || m.text !== "check the feeds") {
            return unknown(m.agent_id ?? "");
          }
          return [newTextMsg(TypeProcessSend, "sent to digest")];
        default:
          return errReply(`unexpected ${m.type}`);
      }
    });
    const base = await apiServerAt(sock, { rate_limit: { enabled: false, requests_per_minute: 0, burst_size: 0, excluded_paths: [] } });

    const list = await doReq(base, "GET", "/api/v1/processes");
    expect(list.status).toBe(200);
    const gotList = list.json() as { data: Array<{ id: string; state: string; budget: { resets_at: string } }> };
    expect(gotList.data).toHaveLength(1);
    expect(gotList.data[0]!.id).toBe("digest");
    expect(gotList.data[0]!.budget.resets_at).not.toBe("");

    const cases: Array<[string, string, string | undefined, number]> = [
      ["GET", "/api/v1/processes/digest", undefined, 200],
      ["GET", "/api/v1/processes/nope", undefined, 404],
      ["POST", "/api/v1/processes/digest/start", undefined, 200],
      ["POST", "/api/v1/processes/busy/start", undefined, 409],
      ["POST", "/api/v1/processes/nope/stop", undefined, 404],
      ["POST", "/api/v1/processes/digest/stop", undefined, 200],
      ["POST", "/api/v1/processes/digest/messages", `{"text":"check the feeds"}`, 200],
      ["POST", "/api/v1/processes/busy/messages", `{"text":"x"}`, 409],
      ["POST", "/api/v1/processes/digest/messages", `{"text":" "}`, 400],
      ["PATCH", "/api/v1/processes/digest", `{"every":"10s"}`, 200],
      ["PATCH", "/api/v1/processes/digest", `{"every":"not-a-duration"}`, 400],
      ["PATCH", "/api/v1/processes/digest", "", 400],
      ["PATCH", "/api/v1/processes/nope", `{"tool":"x"}`, 404],
    ];
    for (const [method, target, body, want] of cases) {
      const w = await doReq(base, method, target, body);
      expect(w.status, `${method} ${target}`).toBe(want);
    }
  });
});

describe("tool version endpoints", () => {
  it("maps versions and restore", async () => {
    const info = {
      name: "digest",
      version: 3,
      probation: true,
      written_by: "conv-1",
      updated_at: "2026-10-11T09:00:00Z",
      previous: [{ version: 2, written_by: "conv-1", written_at: "2026-10-10T09:00:00Z", lines: 12 }],
    };
    const sock = scriptedDaemon((m) => {
      if (m.type === TypeToolVersions && m.tool_name === "digest") {
        return textReply(TypeToolVersions, info);
      }
      if (m.type === TypeToolRestore && m.tool_name === "digest" && m.text === "2") {
        return [newTextMsg(TypeToolRestore, `restored version 2 of tool "digest"`)];
      }
      if (m.type === TypeToolRestore && m.tool_name === "digest") {
        return errReply(`tool "digest" has no version ${m.text}`);
      }
      return errReply(`no tool "${m.tool_name}" written by Nine: not found`);
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "GET", "/api/v1/tools/digest/versions");
    expect(w.status).toBe(200);
    const got = w.json() as { version: number; probation: boolean; previous: Array<{ version: number; lines: number }> };
    expect(got.version).toBe(3);
    expect(got.probation).toBe(true);
    expect(got.previous).toHaveLength(1);
    expect(got.previous[0]!.lines).toBe(12);

    const cases: Array<[string, string, number]> = [
      ["GET", "/api/v1/tools/nope/versions", 404],
      ["POST", "/api/v1/tools/digest/versions/2/restore", 200],
      ["POST", "/api/v1/tools/digest/versions/9/restore", 404],
      ["POST", "/api/v1/tools/nope/versions/1/restore", 404],
    ];
    for (const [method, target, want] of cases) {
      const w2 = await doReq(base, method, target);
      expect(w2.status, target).toBe(want);
    }
  });
});

describe("cancel turn", () => {
  it("reports whether a turn was cancelled", async () => {
    const sock = scriptedDaemon((m) => {
      if (m.type !== TypeTurnCancel) {
        return errReply("unexpected");
      }
      switch (m.agent_id) {
        case "busy":
          return [newTextMsg(TypeTurnCancel, "cancelled")];
        case "idle":
          return [newTextMsg(TypeTurnCancel, "idle")];
        default:
          return errReply(`session ${m.agent_id} not found`);
      }
    });
    const base = await apiServerAt(sock);

    const cases: Array<[string, number, boolean]> = [
      ["busy", 200, true],
      ["idle", 200, false],
      ["nope", 404, false],
    ];
    for (const [id, status, cancelled] of cases) {
      const w = await doReq(base, "POST", `/api/v1/conversations/${id}/cancel`);
      expect(w.status, id).toBe(status);
      if (status !== 200) continue;
      const got = w.json() as { id: string; cancelled: boolean };
      expect(got.id).toBe(id);
      expect(got.cancelled).toBe(cancelled);
    }
  });
});

describe("memory endpoints", () => {
  it("lists with sizes and reads one key at a time", async () => {
    const sock = scriptedDaemon((m) => {
      switch (m.type) {
        case TypeMemoryList:
          return textReply(TypeMemoryList, [{ key: "self/identity", bytes: 14, updated_at: "2026-10-18" }]);
        case TypeMemoryGet:
          if (m.text !== "self/identity") {
            return errReply(`memory key ${m.text} not found`);
          }
          return textReply(TypeMemoryGet, { key: m.text, value: "Nine, a daemon" });
        default:
          return errReply(`unexpected ${m.type}`);
      }
    });
    const base = await apiServerAt(sock);

    const list = await doReq(base, "GET", "/api/v1/memory");
    const gotList = list.json() as { entries: Array<{ key: string; bytes: number }> };
    expect(gotList.entries).toHaveLength(1);
    expect(gotList.entries[0]!.key).toBe("self/identity");
    expect(gotList.entries[0]!.bytes).toBe(14);

    const v = await doReq(base, "GET", "/api/v1/memory/value?key=self%2Fidentity");
    const gotV = v.json() as { key: string; value: string };
    expect(gotV.value).toBe("Nine, a daemon");

    const missing = await doReq(base, "GET", "/api/v1/memory/value?key=nope");
    expect(missing.status).toBe(404);
    const empty = await doReq(base, "GET", "/api/v1/memory/value?key=");
    expect(empty.status).toBe(400);
  });
});

describe("set plan mode", () => {
  it("sets a mode on a loaded session", async () => {
    const sock = scriptedDaemon((m) => {
      if (m.agent_id !== "abc") {
        return [newAgentErrorMsg(m.agent_id ?? "", "conversation not found")];
      }
      return [newTextMsg(TypeSetPlanMode, `plan mode: ${m.text}`)];
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "POST", "/api/v1/conversations/abc/plan-mode", `{"mode":"always"}`);
    const got = w.json() as { id: string; plan_mode: string };
    expect(got.id).toBe("abc");
    expect(got.plan_mode).toBe("always");

    const bad = await doReq(base, "POST", "/api/v1/conversations/abc/plan-mode", `{"mode":"sometimes"}`);
    expect(bad.status).toBe(400);
    const missing = await doReq(base, "POST", "/api/v1/conversations/zzz/plan-mode", `{"mode":"off"}`);
    expect(missing.status).toBe(404);
  });
});
