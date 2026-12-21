import { describe, expect, it } from "vitest";

import { InterceptedDefs } from "../agent/intercepted.js";
import { subAgentDefs } from "../agent/register_subagents.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import { SkillSourceAgent, type Skill } from "../memory/skills.js";
import { AnalystRole, newRoleRegistry } from "./roles.js";

// Port of internal/runtime/roles_test.go.

async function newRoleTestStore(): Promise<Store> {
  return openTestStore();
}

describe("role registry", () => {
  it("built-in roots", () => {
    const reg = newRoleRegistry(null, "");

    const orch = reg.resolve("orchestrator");
    // Narrowed to the orchestration set at the board change
    // (adr/orchestrator-board.md §2.2): not allTools, but still a delegating,
    // goal-spawning, persisting, interactive root.
    expect(orch.allTools).toBe(false);
    expect(orch.delegates).toBe(true);
    expect(orch.spawnsGoals).toBe(true);
    expect(orch.persists).toBe(true);
    expect(orch.interactive).toBe(true);
    for (const want of ["board_post", "board_list", "role_search", "memory_set", "agent_stop", "process_list"]) {
      expect((orch.tools ?? []).includes(want), want).toBe(true);
    }
    for (const banned of ["shell", "write_file", "read_file"]) {
      expect((orch.tools ?? []).includes(banned), banned).toBe(false);
    }
    expect(orch.systemPrompt).toBe("");

    const exec = reg.resolve("executor");
    expect(exec.allTools).toBe(true);
    expect(exec.delegates).toBe(true);
    expect(exec.spawnsGoals).toBe(false);
    expect(exec.persists).toBe(false);
    expect(exec.interactive).toBe(false);
    expect(exec.systemPrompt).toContain("sub-agent mode");

    const refl = reg.resolve("reflection");
    expect(refl.allTools).toBe(false);
    expect(refl.delegates).toBe(false);
    expect(refl.spawnsGoals).toBe(false);
    for (const want of ["memory_get", "memory_set", "skill_read"]) {
      expect((refl.tools ?? []).includes(want), want).toBe(true);
    }

    const pursue = reg.resolve("pursue");
    expect(pursue.allTools).toBe(true);
    expect(pursue.delegates).toBe(true);
    expect(pursue.spawnsGoals).toBe(false);
  });

  it("unknown falls back to the default leaf", () => {
    const reg = newRoleRegistry(null, "");
    expect(reg.resolve("no-such-role").name).toBe("executor");
    expect(reg.resolve("").name).toBe("executor");

    const custom = newRoleRegistry(null, "report-writer");
    expect(custom.resolve("").name).toBe("report-writer");
  });

  // Gate 3 (adr/roles-design.md §12): an agent-authored skill with a role block
  // is purely restrictive — structural flags are ignored and forced to leaf
  // defaults (R-ROLE.7).
  it("agent-authored role is purely restrictive", async () => {
    const store = await newRoleTestStore();
    store.skillUpsert({
      name: "auditor",
      description: "read-only auditor",
      source: SkillSourceAgent,
      tags: null,
      content:
        "---\nrole:\n  tools: [memory_get, memory_list]\n  delegates: true\n  spawns_goals: true\n  persists: true\n  interactive: true\n  profile: [active]\n---\nAudit persona.",
    } as Skill);

    const reg = newRoleRegistry(store, "");
    const role = reg.resolve("auditor");
    expect(role.name).toBe("auditor");
    expect(role.delegates).toBe(false);
    expect(role.spawnsGoals).toBe(false);
    expect(role.persists).toBe(false);
    expect(role.interactive).toBe(false);
    expect(role.profile).toBeNull();
    expect(role.allTools).toBe(false);
    expect((role.tools ?? []).length).toBe(2);
    expect(role.systemPrompt).toContain("Audit persona");

    // A wildcard agent role stays a leaf too (gate 3's tools: "*" variant).
    store.skillUpsert({
      name: "escalator",
      description: "",
      source: SkillSourceAgent,
      tags: null,
      content: '---\nrole:\n  tools: "*"\n  persists: true\n---\n',
    } as Skill);
    const got = reg.resolve("escalator");
    expect(got.persists).toBe(false);
    expect(got.allTools).toBe(true);
  });

  // An agent-authored skill without a role block is not a role: it resolves to
  // the default leaf.
  it("agent skill without a role block is not a role", async () => {
    const store = await newRoleTestStore();
    store.skillUpsert({ name: "notes", description: "", source: SkillSourceAgent, tags: null, content: "just knowledge" } as Skill);
    const reg = newRoleRegistry(store, "");
    expect(reg.resolve("notes").name).toBe("executor");
  });

  // resolveLeaf ignores root-only flags even for built-in roots (R-ROLE.9).
  it("resolveLeaf forces leaf flags", () => {
    const reg = newRoleRegistry(null, "");
    const leaf = reg.resolveLeaf("orchestrator");
    expect(leaf.spawnsGoals).toBe(false);
    expect(leaf.persists).toBe(false);
    expect(leaf.interactive).toBe(false);
    expect(leaf.profile).toBeNull();
    // executor keeps delegates (backward compat: a depth-1 leaf may
    // sub-delegate).
    expect(reg.resolveLeaf("executor").delegates).toBe(true);
    expect(reg.resolveLeaf("software-dev").delegates).toBe(false);
  });

  // agent.DefaultRoleEnum — the static fallback used by storeless callers —
  // stays in sync with the built-in leaf roles (guards against description/
  // registry drift). A live daemon renders the enum instead; see
  // "rendered role enum covers store roles" below.
  it("default role enum mentions built-in leaf roles", () => {
    let schema = "";
    for (const def of InterceptedDefs) {
      if (def.name === "run_agent") {
        schema = JSON.stringify(def.input_schema);
      }
    }
    expect(schema).not.toBe("");
    expect(schema).toContain(`"role"`);
    // Derive the expected set from the registry itself rather than a hardcoded
    // list: adding a new built-in leaf role skill then forces the run_agent
    // description to mention it (or this test fails), closing the drift window.
    const reg = newRoleRegistry(null, "");
    const leaves = reg.leafRoles();
    expect(leaves.length > 0).toBe(true);
    for (const name of leaves) {
      expect(reg.resolve(name).name).toBe(name);
      expect(schema).toContain(name);
    }
  });

  // A store-backed role skill reaches the delegation schemas the model actually
  // sees (R-ROLE.8). Before the enum was rendered from the live registry, such
  // a role resolved correctly but was never advertised — it only worked if the
  // model happened to guess its name. The null-store fallback cannot catch
  // this, so this test uses a real store.
  it("rendered role enum covers store roles", async () => {
    const store = await newRoleTestStore();
    store.skillUpsert({
      name: "data-wrangler",
      description: `Clean and reshape datasets — "files" and shell, no network.`,
      content: "---\nname: data-wrangler\nrole:\n  tools: [shell, read_file]\n---\n\nWrangle data.",
      source: SkillSourceAgent,
      tags: null,
    } as Skill);

    const reg = newRoleRegistry(store, "");
    const enm = reg.roleEnum();
    expect(enm).toContain("data-wrangler");
    // Built-ins must survive alongside it.
    expect(enm).toContain("executor");

    let checked = 0;
    for (const def of subAgentDefs(enm)) {
      if (def.name !== "run_agent" && def.name !== "run_agents") {
        continue;
      }
      checked++;
      const schema = JSON.stringify(def.input_schema);
      // run_agent lists the roles; run_agents' tasks point to that list
      // rather than repeat it.
      if (def.name === "run_agent") {
        expect(schema).toContain("data-wrangler");
      }
      if (def.name === "run_agents") {
        expect(schema).toContain("run_agent's roles");
      }
      // The description above carries embedded quotes on purpose: the role
      // property is spliced into raw JSON, so it must be escaped, not
      // concatenated.
      expect(() => JSON.parse(schema)).not.toThrow();
    }
    expect(checked).toBe(2);
  });

  // The rendered enum is stable across calls: it feeds a tool schema, so a
  // nondeterministic order would churn the prompt on every build.
  it("role enum is deterministic", async () => {
    const store = await newRoleTestStore();
    for (const name of ["zeta-role", "alpha-role", "mid-role"]) {
      store.skillUpsert({
        name,
        description: "Test role " + name,
        content: "---\nname: " + name + "\nrole:\n  tools: [read_file]\n---\n\nBody.",
        source: SkillSourceAgent,
        tags: null,
      } as Skill);
    }
    const reg = newRoleRegistry(store, "");
    const first = reg.roleEnum();
    for (let i = 0; i < 8; i++) {
      expect(reg.roleEnum()).toBe(first);
    }
    // Store roles are sorted among themselves.
    const a = first.indexOf("alpha-role");
    const m = first.indexOf("mid-role");
    const z = first.indexOf("zeta-role");
    expect(a < m && m < z).toBe(true);
  });

  it("analyst role loads", () => {
    const reg = newRoleRegistry(null, "");

    const role = reg.resolve(AnalystRole);
    expect(role.systemPrompt).not.toBe("");
    expect(role.allTools).toBe(false);
    expect((role.tools ?? []).length).toBe(0);
  });
});
