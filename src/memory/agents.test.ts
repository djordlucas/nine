import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import { AgentActive, AgentStaged, type AgentPatch } from "./agents.js";
import { agentBundleTar, parseAgentBundleTar, AgentBundleFormat } from "./agent_bundle.js";
import "./agents.js";

// Port of internal/memory/agents_test.go.
describe("agent CRUD", () => {
  it("creates, gets, lists, versions and deletes", async () => {
    const store = await openTestStore();

    // Create requires a name and a JSON-array skills field.
    expect(() => store.agentCreate("  ", "", "", "", "", "")).toThrow();
    expect(() => store.agentCreate("a", "", "not-json", "", "", "")).toThrow();

    const a1 = store.agentCreate("Researcher", "researcher", `["web"]`, `{"k":"v"}`, "", "");
    expect(a1.id).not.toBe("");
    expect(a1.version).toBe(1);
    expect(a1.name).toBe("Researcher");
    expect(a1.role).toBe("researcher");

    // Get + list.
    const [got, ok] = store.agentGet(a1.id);
    expect(ok).toBe(true);
    expect(got!.name).toBe("Researcher");
    expect(got!.skills).toBe(`["web"]`);
    expect(store.agentGet("agent_nope")[1]).toBe(false);
    expect(store.agentList()).toHaveLength(1);

    // Update bumps the version and records both versions; null fields are
    // unchanged, an empty name is refused.
    const upd = store.agentUpdate(a1.id, { role: "writer" });
    expect(upd[0]!.version).toBe(2);
    expect(upd[0]!.role).toBe("writer");
    expect(upd[0]!.name).toBe("Researcher");
    expect(() => store.agentUpdate(a1.id, { name: "" })).toThrow();
    expect(store.agentUpdate("agent_nope", { role: "writer" })[1]).toBe(false);

    const versions = store.agentVersions(a1.id)!;
    expect(versions).toHaveLength(2);
    expect(versions[0]!.version).toBe(1);
    expect(versions[1]!.version).toBe(2);
    const v1 = JSON.parse(versions[0]!.definition);
    expect(v1.role).toBe("researcher");

    // Delete removes the row and its versions.
    expect(store.agentDelete(a1.id)).toBe(true);
    expect(store.agentGet(a1.id)[1]).toBe(false);
    expect(store.agentVersions(a1.id) ?? []).toHaveLength(0);
    expect(store.agentDelete(a1.id)).toBe(false);
  });
});

describe("agent context mode", () => {
  it("accepts inherit/trim/compact and refuses anything else", async () => {
    const store = await openTestStore();

    const a = store.agentCreate("C1", "", "", "", "", "compact");
    expect(a.context).toBe("compact");
    expect(() => store.agentCreate("C2", "", "", "", "", "bogus")).toThrow();

    // Patch round-trips; empty clears back to inherit.
    const upd = store.agentUpdate(a.id, { context: "trim" });
    expect(upd[1]).toBe(true);
    expect(upd[0]!.context).toBe("trim");
    expect(store.agentGet(a.id)[0]!.context).toBe("trim");

    const cleared = store.agentUpdate(a.id, { context: "" });
    expect(cleared[0]!.context).toBe("");
    expect(() => store.agentUpdate(a.id, { context: "bogus" as string })).toThrow();
  });
});

describe("agent staging and approve", () => {
  it("moves staged → active and refuses bogus statuses", async () => {
    const store = await openTestStore();

    const staged = store.agentCreateWithStatus("Imported", "researcher", "[]", "", "", "", AgentStaged);
    expect(staged.status).toBe(AgentStaged);
    const active = store.agentCreate("Local", "", "", "", "", "");
    expect(active.status).toBe(AgentActive);

    // Approve moves staged → active; unknown id reports false.
    const [ap, ok] = store.agentApprove(staged.id);
    expect(ok).toBe(true);
    expect(ap!.status).toBe(AgentActive);
    expect(store.agentApprove("agent_nope")[1]).toBe(false);
    expect(() => store.agentCreateWithStatus("x", "", "", "", "", "", "bogus")).toThrow();
  });
});

describe("agent bundle round-trip", () => {
  it("tars and parses back a manifest", async () => {
    const store = await openTestStore();
    const a = store.agentCreate("Researcher", "researcher", `["web","git"]`, `{"persona":"x"}`, `{"interval":"1h"}`, "");

    const tarBytes = agentBundleTar(a);
    const m = parseAgentBundleTar(tarBytes);
    expect(m.format).toBe(AgentBundleFormat);
    expect(m.name).toBe("Researcher");
    expect(m.role).toBe("researcher");
    expect(m.source_agent_id).toBe(a.id);

    const skills = m.skills as string[];
    expect(skills).toHaveLength(2);
    expect(skills[0]).toBe("web");
    expect((m.self_model as Record<string, string>)["persona"]).toBe("x");

    expect(() => parseAgentBundleTar(new TextEncoder().encode("not a tar"))).toThrow();
  });
});
