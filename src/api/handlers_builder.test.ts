import { describe, expect, it } from "vitest";
import { newTextMsg } from "../protocol/messages.js";
import {
  TypeMemoryDelete,
  TypeMemorySet,
  TypeRolesList,
  TypeSkillCreate,
  TypeSkillDelete,
  TypeSkillGet,
  TypeSkillUpdate,
  type Msg,
} from "../protocol/types.js";
import { apiServerAt, doReq, errReply, scriptedDaemon, textReply } from "./helpers.test.js";

// Port of internal/api/handlers_builder_test.go: the Builder's skill, role and
// memory writes over REST, mapped onto the daemon's skill_*/memory_* verbs.

const roleSkillContent =
  "---\n" +
  "name: coder\n" +
  "description: writes code\n" +
  "tags: [role]\n" +
  "role:\n" +
  "  tools: [shell, file_write]\n" +
  "  delegates: false\n" +
  "  spawns_goals: false\n" +
  "  persists: false\n" +
  "  interactive: false\n" +
  "---\n" +
  "writes code\n";

function roleSkillDetail(): Record<string, unknown> {
  return {
    name: "coder",
    description: "writes code",
    tags: ["role"],
    source: "agent",
    content: roleSkillContent,
  };
}

const noRateLimit = { rate_limit: { enabled: false, requests_per_minute: 60, burst_size: 10, excluded_paths: null } };

describe("list roles exposes structural flags", () => {
  it("carries spawns_goals, persists, interactive and leaf", async () => {
    const sock = scriptedDaemon((m) => {
      if (m.type !== TypeRolesList) {
        return errReply(`unexpected ${m.type}`);
      }
      return textReply(TypeRolesList, [
        { name: "coder", all_tools: false, tools: ["shell"], delegates: false, leaf: true, spawns_goals: false, persists: false, interactive: true },
      ]);
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "GET", "/api/v1/roles");
    expect(w.status).toBe(200);
    const body = w.json() as { data: Array<Record<string, unknown>> };
    expect(body.data).toHaveLength(1);
    const r = body.data[0]!;
    for (const f of ["spawns_goals", "persists", "interactive", "leaf"]) {
      expect(f in r, f).toBe(true);
    }
    expect(r["interactive"]).toBe(true);
    expect(r["leaf"]).toBe(true);
    expect(r["spawns_goals"]).toBe(false);
  });
});

describe("create skill endpoint", () => {
  it("writes through and maps refusal to 400", async () => {
    const sock = scriptedDaemon((m) => {
      if (m.type !== TypeSkillCreate) {
        return errReply(`unexpected ${m.type}`);
      }
      const req = JSON.parse(m.text ?? "{}") as { name: string; content: string };
      expect(req.name).toBe("triage");
      expect(req.content).not.toBe("");
      return textReply(TypeSkillCreate, {
        name: req.name,
        description: "sort",
        tags: ["ops"],
        source: "agent",
        content: req.content,
      });
    });
    const base = await apiServerAt(sock, noRateLimit);

    const w = await doReq(base, "POST", "/api/v1/skills", `{"name":"triage","description":"sort","tags":["ops"],"content":"# Triage\\n"}`);
    expect(w.status).toBe(200);
    const sk = w.json() as { name: string; source: string; content: string };
    expect(sk.name).toBe("triage");
    expect(sk.source).toBe("agent");
    expect(sk.content).not.toBe("");

    // Empty name is refused before the daemon is asked.
    expect((await doReq(base, "POST", "/api/v1/skills", `{"name":"  ","content":"x"}`)).status).toBe(400);

    // A daemon refusal (source-owned name) maps to 400.
    const sock2 = scriptedDaemon(() => errReply("skill triage is owned by its source file"));
    const base2 = await apiServerAt(sock2);
    expect((await doReq(base2, "POST", "/api/v1/skills", `{"name":"triage","content":"x"}`)).status).toBe(400);
  });
});

describe("update skill endpoint", () => {
  it("patches content and maps 404", async () => {
    const sock = scriptedDaemon((m) => {
      if (m.type !== TypeSkillUpdate) {
        return errReply(`unexpected ${m.type}`);
      }
      expect(m.id).toBe("triage");
      return textReply(TypeSkillUpdate, {
        name: "triage",
        source: "agent",
        content: "# Triage v2\n",
      });
    });
    const base = await apiServerAt(sock, noRateLimit);

    const w = await doReq(base, "PATCH", "/api/v1/skills/triage", `{"content":"# Triage v2\\n"}`);
    expect(w.status).toBe(200);

    // An empty patch is refused before the daemon is asked.
    expect((await doReq(base, "PATCH", "/api/v1/skills/triage", `{}`)).status).toBe(400);

    // A missing skill maps to 404.
    const sock2 = scriptedDaemon(() => errReply("skill not found: nope"));
    const base2 = await apiServerAt(sock2);
    expect((await doReq(base2, "PATCH", "/api/v1/skills/nope", `{"content":"x"}`)).status).toBe(404);
  });
});

describe("delete skill endpoint", () => {
  it("deletes and maps 404 and immutable", async () => {
    const sock = scriptedDaemon((m: Msg) => {
      if (m.type !== TypeSkillDelete || m.id !== "triage") {
        return errReply(`unexpected ${m.type} ${m.id}`);
      }
      return [newTextMsg(TypeSkillDelete, "deleted triage")];
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "DELETE", "/api/v1/skills/triage");
    expect(w.status).toBe(200);
    expect((w.json() as { message: string }).message).toBe("deleted triage");

    const sock2 = scriptedDaemon(() => errReply("skill not found: nope"));
    const base2 = await apiServerAt(sock2);
    expect((await doReq(base2, "DELETE", "/api/v1/skills/nope")).status).toBe(404);

    const sock3 = scriptedDaemon(() => errReply("skill builtin is owned by its source file"));
    const base3 = await apiServerAt(sock3);
    expect((await doReq(base3, "DELETE", "/api/v1/skills/builtin")).status).toBe(400);
  });
});

describe("create role endpoint", () => {
  it("composes a role skill and rejects empty roles", async () => {
    const sock = scriptedDaemon((m) => {
      switch (m.type) {
        case TypeSkillCreate: {
          // The role is composed as a role skill: the content must carry the
          // role frontmatter block with the requested flags.
          const req = JSON.parse(m.text ?? "{}") as { name: string; content: string };
          for (const want of ["name: coder", "tags: [role]", "role:", "tools: [shell, file_write]"]) {
            expect(req.content, want).toContain(want);
          }
          return textReply(TypeSkillCreate, roleSkillDetail());
        }
        case TypeRolesList:
          return textReply(TypeRolesList, [
            { name: "coder", description: "writes code", tools: ["shell", "file_write"], leaf: true, interactive: false },
          ]);
        default:
          return errReply(`unexpected ${m.type}`);
      }
    });
    const base = await apiServerAt(sock, noRateLimit);

    const w = await doReq(base, "POST", "/api/v1/roles", `{"name":"coder","description":"writes code","tools":["shell","file_write"]}`);
    expect(w.status).toBe(200);
    const role = w.json() as { name: string; tools: string[]; leaf: boolean };
    expect(role.name).toBe("coder");
    expect(role.tools).toHaveLength(2);
    expect(role.leaf).toBe(true);

    // A role needs all_tools or a non-empty allowlist.
    expect((await doReq(base, "POST", "/api/v1/roles", `{"name":"empty"}`)).status).toBe(400);
    expect((await doReq(base, "POST", "/api/v1/roles", `{"name":"  "}`)).status).toBe(400);
  });
});

describe("update role endpoint", () => {
  it("re-renders the role skill and refuses non-roles", async () => {
    const sock = scriptedDaemon((m) => {
      switch (m.type) {
        case TypeSkillGet:
          return textReply(TypeSkillGet, roleSkillDetail());
        case TypeSkillUpdate: {
          const patch = JSON.parse(m.text ?? "{}") as { content?: string };
          expect(patch.content ?? "").toContain("delegates: true");
          return textReply(TypeSkillUpdate, roleSkillDetail());
        }
        case TypeRolesList:
          return textReply(TypeRolesList, [
            { name: "coder", tools: ["shell", "file_write"], delegates: true, leaf: true },
          ]);
        default:
          return errReply(`unexpected ${m.type}`);
      }
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "PATCH", "/api/v1/roles/coder", `{"delegates":true}`);
    expect(w.status).toBe(200);
    const role = w.json() as { name: string; delegates: boolean };
    expect(role.name).toBe("coder");
    expect(role.delegates).toBe(true);

    // A skill without a role block is not a role.
    const sock2 = scriptedDaemon((m) => {
      if (m.type === TypeSkillGet) {
        return textReply(TypeSkillGet, {
          name: "triage",
          source: "user",
          content: "---\nname: triage\n---\njust a skill\n",
        });
      }
      return errReply(`unexpected ${m.type}`);
    });
    const base2 = await apiServerAt(sock2, noRateLimit);
    expect((await doReq(base2, "PATCH", "/api/v1/roles/triage", `{"delegates":true}`)).status).toBe(400);
    expect((await doReq(base2, "DELETE", "/api/v1/roles/triage")).status).toBe(400);
  });
});

describe("delete role endpoint", () => {
  it("deletes the role skill and maps 404", async () => {
    const sock = scriptedDaemon((m) => {
      switch (m.type) {
        case TypeSkillGet:
          return textReply(TypeSkillGet, roleSkillDetail());
        case TypeSkillDelete:
          expect(m.id).toBe("coder");
          return [newTextMsg(TypeSkillDelete, "deleted coder")];
        default:
          return errReply(`unexpected ${m.type}`);
      }
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "DELETE", "/api/v1/roles/coder");
    expect(w.status).toBe(200);
    expect((w.json() as { message: string }).message).toBe("deleted coder");

    const sock2 = scriptedDaemon(() => errReply("skill not found: nope"));
    const base2 = await apiServerAt(sock2);
    expect((await doReq(base2, "DELETE", "/api/v1/roles/nope")).status).toBe(404);
  });
});

describe("set memory value endpoint", () => {
  it("writes through and maps refusal to 500", async () => {
    const sock = scriptedDaemon((m) => {
      if (m.type !== TypeMemorySet) {
        return errReply(`unexpected ${m.type}`);
      }
      const req = JSON.parse(m.text ?? "{}") as { key: string; value: string };
      expect(req.key).toBe("self/identity");
      expect(req.value).toBe("v");
      return [newTextMsg(TypeMemorySet, "ok")];
    });
    const base = await apiServerAt(sock, noRateLimit);

    const w = await doReq(base, "PUT", "/api/v1/memory/value", `{"key":"self/identity","value":"v"}`);
    expect(w.status).toBe(200);
    const kv = w.json() as { key: string; value: string };
    expect(kv.key).toBe("self/identity");
    expect(kv.value).toBe("v");

    expect((await doReq(base, "PUT", "/api/v1/memory/value", `{"key":"","value":"v"}`)).status).toBe(400);

    const sock2 = scriptedDaemon(() => errReply("store is read-only"));
    const base2 = await apiServerAt(sock2);
    expect((await doReq(base2, "PUT", "/api/v1/memory/value", `{"key":"k","value":"v"}`)).status).toBe(500);
  });
});

describe("delete memory value endpoint", () => {
  it("deletes by key and requires the key param", async () => {
    const sock = scriptedDaemon((m: Msg) => {
      if (m.type !== TypeMemoryDelete || m.text !== "self/identity") {
        return errReply(`unexpected ${m.type} ${m.text}`);
      }
      return [newTextMsg(TypeMemoryDelete, "ok")];
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "DELETE", "/api/v1/memory/value?key=self%2Fidentity");
    expect(w.status).toBe(200);
    expect((w.json() as { message: string }).message).toBe("deleted self/identity");

    expect((await doReq(base, "DELETE", "/api/v1/memory/value")).status).toBe(400);
  });
});
