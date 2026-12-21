import { describe, expect, it } from "vitest";
import { newConversationIDMsg, newTextMsg } from "../protocol/messages.js";
import {
  TypeBoardCreate,
  TypeBoardDelete,
  TypeBoardGet,
  TypeBoardList,
  TypeBoardUpdate,
  TypeNewConversation,
  TypePluginInstall,
  TypeRolesList,
  type Msg,
} from "../protocol/types.js";
import { apiServerAt, doReq, errReply, scriptedDaemon, textReply } from "./helpers.test.js";

// Port of internal/api/handlers_board_test.go.
const noRateLimit = { rate_limit: { enabled: false, requests_per_minute: 60, burst_size: 10, excluded_paths: null } };

describe("board CRUD endpoints", () => {
  it("maps list, create, get, patch, delete and the 404s", async () => {
    const task = {
      id: "task_1",
      title: "Fix queue",
      spec: "spec",
      posted_by: "operator",
      status: "queued",
      source: "post",
      depth: 0,
      created_at: "2026-11-10T12:00:00.000Z",
      updated_at: "2026-11-10T12:00:00.000Z",
    };
    const missing = (m: Msg) => errReply(`board task "${m.id}" not found`);
    const sock = scriptedDaemon((m) => {
      switch (m.type) {
        case TypeBoardList:
          return textReply(TypeBoardList, [task]);
        case TypeBoardGet:
          return m.id === "task_nope" ? missing(m) : textReply(TypeBoardGet, task);
        case TypeBoardCreate:
          return textReply(TypeBoardCreate, task);
        case TypeBoardUpdate:
          return m.id === "task_nope" ? missing(m) : textReply(TypeBoardUpdate, task);
        case TypeBoardDelete:
          if (m.id === "task_nope") return missing(m);
          return [newTextMsg(TypeBoardDelete, `deleted ${m.id}`)];
        default:
          return errReply(`unexpected ${m.type}`);
      }
    });
    const base = await apiServerAt(sock, noRateLimit);

    // list
    const list = await doReq(base, "GET", "/api/v1/board?status=queued");
    expect(list.status).toBe(200);
    const page = list.json() as { data: Array<{ id: string; status: string }> };
    expect(page.data).toHaveLength(1);
    expect(page.data[0]!.id).toBe("task_1");
    expect(page.data[0]!.status).toBe("queued");

    // bad status filter
    expect((await doReq(base, "GET", "/api/v1/board?status=bogus")).status).toBe(400);

    // create
    expect((await doReq(base, "POST", "/api/v1/board", `{"title":"Fix queue","spec":"spec"}`)).status).toBe(200);
    expect((await doReq(base, "POST", "/api/v1/board", `{"spec":"x"}`)).status).toBe(400);

    // get + 404
    expect((await doReq(base, "GET", "/api/v1/board/task_1")).status).toBe(200);
    expect((await doReq(base, "GET", "/api/v1/board/task_nope")).status).toBe(404);

    // patch + 404
    expect((await doReq(base, "PATCH", "/api/v1/board/task_1", `{"status":"done","result":"ok"}`)).status).toBe(200);
    expect((await doReq(base, "PATCH", "/api/v1/board/task_1", `{}`)).status).toBe(400);
    expect((await doReq(base, "PATCH", "/api/v1/board/task_nope", `{"title":"x"}`)).status).toBe(404);

    // delete + 404
    const del = await doReq(base, "DELETE", "/api/v1/board/task_1");
    expect(del.status).toBe(200);
    const delBody = del.json() as { id: string; message: string };
    expect(delBody.id).toBe("task_1");
    expect(delBody.message).not.toBe("");
    expect((await doReq(base, "DELETE", "/api/v1/board/task_nope")).status).toBe(404);
  });
});

describe("roles endpoint and role on create", () => {
  it("lists roles and passes the conversation role", async () => {
    let sawRole = "";
    const sock = scriptedDaemon((m) => {
      switch (m.type) {
        case TypeRolesList:
          return textReply(TypeRolesList, [
            { name: "orchestrator", description: "root", tools: ["board_post"] },
            { name: "executor", all_tools: true, delegates: true },
          ]);
        case TypeNewConversation:
          sawRole = m.role ?? "";
          return [newConversationIDMsg("c1")];
        default:
          return errReply(`unexpected ${m.type}`);
      }
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "GET", "/api/v1/roles");
    expect(w.status).toBe(200);
    const roles = w.json() as { data: Array<{ name: string; all_tools: boolean; tools: string[] }> };
    expect(roles.data).toHaveLength(2);
    expect(roles.data[0]!.name).toBe("orchestrator");
    expect(roles.data[1]!.all_tools).toBe(true);

    const created = await doReq(base, "POST", "/api/v1/conversations", `{"interactive":true,"role":"monitor"}`);
    expect(created.status).toBe(201);
    expect(sawRole).toBe("monitor");
  });
});

describe("board role passthrough", () => {
  it("travels create, patch and refusal", async () => {
    let gotCreate = "";
    let gotUpdate = "";
    const sock = scriptedDaemon((m) => {
      switch (m.type) {
        case TypeBoardCreate:
          gotCreate = m.text ?? "";
          if (gotCreate.includes("no-such-role")) {
            return errReply(`board task role "no-such-role" is unknown or not a leaf role`);
          }
          return textReply(TypeBoardCreate, { id: "task_1", title: "t", status: "queued", role: "researcher" });
        case TypeBoardUpdate:
          gotUpdate = m.text ?? "";
          return textReply(TypeBoardUpdate, { id: m.id, title: "t", status: "queued", role: "executor" });
        default:
          return errReply(`unexpected ${m.type}`);
      }
    });
    const base = await apiServerAt(sock, noRateLimit);

    const created = await doReq(base, "POST", "/api/v1/board", `{"title":"t","role":"researcher"}`);
    expect(created.status).toBe(200);
    expect(gotCreate).toContain(`"role":"researcher"`);
    const createdBody = created.json() as { role?: string };
    expect(createdBody.role).toBe("researcher");

    const patched = await doReq(base, "PATCH", "/api/v1/board/task_1", `{"role":"executor"}`);
    expect(patched.status).toBe(200);
    expect(gotUpdate).toContain(`"role":"executor"`);

    // A refused role is a 400 with the daemon's reason.
    const refused = await doReq(base, "POST", "/api/v1/board", `{"title":"t","role":"no-such-role"}`);
    expect(refused.status).toBe(400);
    expect(refused.text).toContain("not a leaf");
  });
});

describe("install plugin endpoint", () => {
  it("crosses files base64 and maps refusal to 400", async () => {
    let gotText = "";
    const sock = scriptedDaemon((m) => {
      if (m.type === TypePluginInstall) {
        gotText = m.text ?? "";
        if (gotText.includes("Y29sbGlzaW9u")) {
          // base64 of "collision"
          return errReply(`plugin install: tool "echo" already provided by "first"`);
        }
        return textReply(TypePluginInstall, [
          { name: "weather", source: "user", loaded: true, tools: ["echo"] },
        ]);
      }
      return errReply(`unexpected ${m.type}`);
    });
    const base = await apiServerAt(sock, noRateLimit);

    const manifestB64 = Buffer.from(`name = "weather"\nentrypoint = "./weather-bin"\n`).toString("base64");
    const binB64 = Buffer.from("bin").toString("base64");
    const w = await doReq(base, "POST", "/api/v1/plugins/install", `{"files":{"weather.toml":"${manifestB64}","weather-bin":"${binB64}"}}`);
    expect(w.status).toBe(200);
    expect(gotText).toContain(`"weather.toml":"${manifestB64}"`);
    const resp = w.json() as { loaded_count: number; plugins: Array<{ name: string; loaded: boolean; tools: string[] }> };
    expect(resp.loaded_count).toBe(1);
    expect(resp.plugins).toHaveLength(1);
    expect(resp.plugins[0]!.name).toBe("weather");

    // Missing files is a client error; a daemon refusal maps to 400.
    const empty = await doReq(base, "POST", "/api/v1/plugins/install", `{"files":{}}`);
    expect(empty.status).toBe(400);
    const refused = await doReq(base, "POST", "/api/v1/plugins/install", `{"files":{"x.toml":"${Buffer.from("collision").toString("base64")}"}}`);
    expect(refused.status).toBe(400);
    expect(refused.text).toContain("already provided by");
  });
});
