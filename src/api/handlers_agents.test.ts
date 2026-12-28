import { describe, expect, it } from "vitest";
import { newTextMsg } from "../protocol/messages.js";
import {
  TypeAgentApprove,
  TypeAgentCreate,
  TypeAgentDelete,
  TypeAgentExport,
  TypeAgentGet,
  TypeAgentImport,
  TypeAgentList,
  TypeAgentRun,
  TypeAgentUpdate,
  TypeAgentLoopGet,
  TypeAgentLoopAdopt,
  TypeAgentLoopRollback,
  TypeAgentLoopWrite,
  TypeGrantsDecide,
  type Msg,
} from "../protocol/types.js";
import { apiServerAt, doReq, errReply, scriptedDaemon, textReply } from "./helpers.test.js";

// Port of internal/api/handlers_agents_test.go.

// agentFixture mirrors the daemon's Agent row shape on the wire.
function agentFixture(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "agent_1",
    version: 2,
    definition: { name: "Researcher", role: "researcher", skills: ["web"] },
    created_at: "2026-11-16T10:00:00.000Z",
    updated_at: "2026-11-16T11:00:00.000Z",
    ...over,
  };
}

describe("agent context field", () => {
  it("flows create → wire → response, and patch → wire", async () => {
    const agent = agentFixture({
      version: 1,
      definition: { name: "Researcher", context: "compact" },
      updated_at: "2026-11-16T10:00:00.000Z",
    });
    let createdDef: { context?: string } | undefined;
    let patched: Record<string, unknown> | undefined;
    const sock = scriptedDaemon((m) => {
      switch (m.type) {
        case TypeAgentCreate:
          try {
            createdDef = JSON.parse(m.text ?? "{}") as { context?: string };
          } catch {
            return errReply("bad definition");
          }
          return textReply(TypeAgentCreate, agent);
        case TypeAgentGet:
          return textReply(TypeAgentGet, agent);
        case TypeAgentUpdate:
          patched = JSON.parse(m.text ?? "{}") as Record<string, unknown>;
          return textReply(TypeAgentUpdate, agent);
        default:
          return errReply(`unexpected ${m.type}`);
      }
    });
    const base = await apiServerAt(sock);

    const created = await doReq(base, "POST", "/api/v1/agents", `{"name":"Researcher","context":"compact"}`);
    expect(created.status).toBe(200);
    expect(createdDef?.context).toBe("compact");
    const createdBody = created.json() as { definition: { context: string } };
    expect(createdBody.definition.context).toBe("compact");

    const got = await doReq(base, "GET", "/api/v1/agents/agent_1");
    expect(got.status).toBe(200);
    const gotBody = got.json() as { definition: { context: string } };
    expect(gotBody.definition.context).toBe("compact");

    const patch = await doReq(base, "PATCH", "/api/v1/agents/agent_1", `{"context":"trim"}`);
    expect(patch.status).toBe(200);
    expect(patched?.["context"]).toBe("trim");
  });
});

describe("agent CRUD endpoints", () => {
  it("maps list, create, get, patch, delete, run, export, import, approve", async () => {
    const agent = agentFixture();
    const missing = (m: Msg) => errReply(`agent "${m.id}" not found`);
    const sock = scriptedDaemon((m) => {
      switch (m.type) {
        case TypeAgentList:
          return textReply(TypeAgentList, [agent]);
        case TypeAgentGet:
          return m.id === "agent_nope" ? missing(m) : textReply(TypeAgentGet, agent);
        case TypeAgentCreate:
          return textReply(TypeAgentCreate, agent);
        case TypeAgentUpdate:
          return m.id === "agent_nope" ? missing(m) : textReply(TypeAgentUpdate, agent);
        case TypeAgentDelete:
          if (m.id === "agent_nope") return missing(m);
          return [newTextMsg(TypeAgentDelete, `deleted ${m.id}`)];
        case TypeAgentRun:
          if (m.id === "agent_nope") return missing(m);
          return textReply(TypeAgentRun, {
            agent_id: m.id,
            conversation_id: "conv_1",
            role: "researcher",
          });
        case TypeAgentExport:
          if (m.id === "agent_nope") return missing(m);
          return textReply(TypeAgentExport, { filename: "Researcher.agent.tar", tar_base64: "dGFy" });
        case TypeAgentImport:
          return textReply(TypeAgentImport, agent);
        case TypeAgentApprove:
          return m.id === "agent_nope" ? missing(m) : textReply(TypeAgentApprove, agent);
        case TypeAgentLoopGet:
          if (m.id === "agent_nope") return missing(m);
          return textReply(TypeAgentLoopGet, {
            sha256: "abc123",
            size: 1024,
            format: "wasip2",
            host_abi: 1,
            capabilities: ["workspace"],
            source: "operator",
            status: "probation",
            rollback_to: "def456",
          });
        case TypeAgentLoopAdopt: {
          if (m.id === "agent_nope") return missing(m);
          const body = JSON.parse(m.text ?? "{}") as { host_abi?: number };
          if (body.host_abi !== 1) {
            return errReply("loop was built against host ABI 9, this daemon provides 1");
          }
          return textReply(TypeAgentLoopAdopt, "adopted loop abc123 for agent_1; it runs under probation first");
        }
        case TypeAgentLoopRollback:
          if (m.id === "agent_nope") return missing(m);
          return textReply(TypeAgentLoopRollback, "rolled agent_1 back to loop def456");
        case TypeAgentLoopWrite: {
          if (m.id === "agent_nope") return missing(m);
          const body = JSON.parse(m.text ?? "{}") as { source?: string };
          if ((body.source ?? "") === "") return errReply("loop authoring requires source");
          return textReply(TypeAgentLoopWrite, "authored loop abc123 for agent_1 (javy 1.0); it runs under probation first");
        }
        case TypeGrantsDecide:
          if (m.text === "teleport") {
            return errReply('workspace action "teleport" is not "grant", "deny" or "revoke"');
          }
          return [newTextMsg(TypeGrantsDecide, `${m.text} workspace to ${m.agent_id}`)];
        default:
          return errReply(`unexpected ${m.type}`);
      }
    });
    // The Go test builds a fresh server per request; one server here would
    // trip its own rate limiter, so the limiter is off for the surface sweep.
    const base = await apiServerAt(sock, { rate_limit: { enabled: false, requests_per_minute: 60, burst_size: 10, excluded_paths: null } });

    // list
    const list = await doReq(base, "GET", "/api/v1/agents");
    expect(list.status).toBe(200);
    const page = list.json() as { data: Array<{ id: string; version: number; definition: { name: string; role: string } }> };
    expect(page.data).toHaveLength(1);
    expect(page.data[0]!.id).toBe("agent_1");
    expect(page.data[0]!.definition.role).toBe("researcher");

    // create
    expect((await doReq(base, "POST", "/api/v1/agents", `{"name":"Researcher","role":"researcher","skills":["web"]}`)).status).toBe(200);

    // get + 404
    expect((await doReq(base, "GET", "/api/v1/agents/agent_1")).status).toBe(200);
    expect((await doReq(base, "GET", "/api/v1/agents/agent_nope")).status).toBe(404);

    // patch + 404
    expect((await doReq(base, "PATCH", "/api/v1/agents/agent_1", `{"role":"writer"}`)).status).toBe(200);
    expect((await doReq(base, "PATCH", "/api/v1/agents/agent_nope", `{"role":"writer"}`)).status).toBe(404);

    // delete + 404
    expect((await doReq(base, "DELETE", "/api/v1/agents/agent_1")).status).toBe(200);
    expect((await doReq(base, "DELETE", "/api/v1/agents/agent_nope")).status).toBe(404);

    // run
    const run = await doReq(base, "POST", "/api/v1/agents/agent_1/run", `{"interactive":true}`);
    expect(run.status).toBe(200);
    const runBody = run.json() as { agent_id: string; conversation_id: string; role: string };
    expect(runBody.conversation_id).toBe("conv_1");
    expect(runBody.agent_id).toBe("agent_1");
    expect(runBody.role).toBe("researcher");
    expect((await doReq(base, "POST", "/api/v1/agents/agent_nope/run", "")).status).toBe(404);

    // export
    const exp = await doReq(base, "GET", "/api/v1/agents/agent_1/export");
    expect(exp.status).toBe(200);
    const expBody = exp.json() as { filename: string; tar_base64: string };
    expect(expBody.tar_base64).toBe("dGFy");
    expect((await doReq(base, "GET", "/api/v1/agents/agent_nope/export")).status).toBe(404);

    // import
    expect((await doReq(base, "POST", "/api/v1/agents/import", `{"tar_base64":"dGFy"}`)).status).toBe(200);

    // approve
    expect((await doReq(base, "POST", "/api/v1/agents/agent_1/approve", "")).status).toBe(200);
    expect((await doReq(base, "POST", "/api/v1/agents/agent_nope/approve", "")).status).toBe(404);

    // per-agent grant action (§2d): the workspace decision over the wire
    const grants = await doReq(base, "POST", "/api/v1/agents/agent_1/grants", `{"action":"grant"}`);
    expect(grants.status).toBe(200);
    expect((grants.json() as { message: string }).message).toBe("grant workspace to agent_1");
    expect((await doReq(base, "POST", "/api/v1/agents/agent_1/grants", `{"action":"teleport"}`)).status).toBe(400);
    expect((await doReq(base, "POST", "/api/v1/agents/agent_1/grants", "")).status).toBe(400);

    // the loop verbs (§2): read, adopt (probation first), rollback
    const loop = await doReq(base, "GET", "/api/v1/agents/agent_1/loop");
    expect(loop.status).toBe(200);
    const loopBody = loop.json() as { sha256: string; status: string; host_abi: number };
    expect(loopBody.sha256).toBe("abc123");
    expect(loopBody.status).toBe("probation");
    expect(loopBody.host_abi).toBe(1);
    expect((await doReq(base, "GET", "/api/v1/agents/agent_nope/loop")).status).toBe(404);
    const adopt = await doReq(base, "PUT", "/api/v1/agents/agent_1/loop", `{"blob_base64":"dGFy","host_abi":1,"source":"operator"}`);
    expect(adopt.status).toBe(200);
    expect((await doReq(base, "PUT", "/api/v1/agents/agent_1/loop", `{"blob_base64":"dGFy","host_abi":9}`)).status).toBe(400);
    expect((await doReq(base, "PUT", "/api/v1/agents/agent_1/loop", "")).status).toBe(400);
    expect((await doReq(base, "POST", "/api/v1/agents/agent_1/loop/rollback", "")).status).toBe(200);
    expect((await doReq(base, "POST", "/api/v1/agents/agent_nope/loop/rollback", "")).status).toBe(404);

    // loop authoring (§2's language half): JS source in, a compiled blob adopted
    const written = await doReq(base, "PUT", "/api/v1/agents/agent_1/loop/source", `{"source":"export const loop = {};","capabilities":["workspace"]}`);
    expect(written.status).toBe(200);
    expect(((written.json() as { message: string }).message)).toContain("probation");
    expect((await doReq(base, "PUT", "/api/v1/agents/agent_1/loop/source", `{"source":""}`)).status).toBe(400);
    expect((await doReq(base, "PUT", "/api/v1/agents/agent_1/loop/source", "")).status).toBe(400);
    expect((await doReq(base, "PUT", "/api/v1/agents/agent_nope/loop/source", `{"source":"x"}`)).status).toBe(404);
  });
});
