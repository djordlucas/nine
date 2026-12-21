import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import { SkillSourceAgent, SkillSourceBuiltin, SkillSourceUser, type Skill } from "../memory/skills.js";
import { seedSkills, seedUserSkills } from "./skills_seed.js";
import { newRoleRegistry } from "./roles.js";

// Port of internal/runtime/skills_seed_test.go.

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

// seedTestStore is memtest.Open.
async function seedTestStore(): Promise<Store> {
  return openTestStore();
}

// tempDir is t.TempDir.
function tempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), "nine-skills-"));
  tmpDirs.push(d);
  return d;
}

// writeSkillFile writes body to <dir>/<rel>, creating parent directories.
function writeSkillFile(dir: string, rel: string, body: string): void {
  const full = path.join(dir, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, body, "utf8");
}

const validSkill = `---
name: deploy-checklist
description: Steps to verify before shipping a release build.
tags: [ops]
---

Run the tests, then tag.
`;

const validRole = `---
name: data-wrangler
description: Clean and reshape datasets.
role:
  tools: [shell, read_file]
---

Wrangle data.
`;

// A valid user skill and role seed as source=user, and an invalid sibling is
// skipped without taking the others (or the boot) down.
describe("SeedUserSkills", () => {
  it("seeds valid and skips invalid", async () => {
    const store = await seedTestStore();
    const dir = tempDir();
    writeSkillFile(dir, "deploy-checklist.md", validSkill);
    writeSkillFile(dir, "roles/data-wrangler.md", validRole);
    // No description — invalid.
    writeSkillFile(dir, "broken.md", "---\nname: broken\n---\n\nBody.\n");

    await seedUserSkills(store, null, dir);

    for (const name of ["deploy-checklist", "data-wrangler"]) {
      const [sk, found] = store.skillGet(name);
      expect(found).toBe(true);
      expect(sk.source).toBe(SkillSourceUser);
    }
    const [, found] = store.skillGet("broken");
    expect(found).toBe(false);
  });

  // A user file may not claim a built-in's name: built-ins are reseeded every
  // boot and would clobber it.
  it("rejects a built-in collision", async () => {
    const store = await seedTestStore();
    await seedSkills(store, null);

    const dir = tempDir();
    writeSkillFile(dir, "git-workflow.md", "---\nname: git-workflow\ndescription: My own version.\n---\n\nMine.\n");
    await seedUserSkills(store, null, dir);

    const [sk, found] = store.skillGet("git-workflow");
    expect(found).toBe(true);
    expect(sk.source).toBe(SkillSourceBuiltin);
    expect(sk.description).not.toBe("My own version.");
  });

  // The directory is the source of truth: removing a file removes the skill,
  // while built-in and agent-authored skills are untouched.
  it("prunes removed files", async () => {
    const store = await seedTestStore();
    const dir = tempDir();
    writeSkillFile(dir, "deploy-checklist.md", validSkill);
    await seedUserSkills(store, null, dir);
    const [, found0] = store.skillGet("deploy-checklist");
    expect(found0).toBe(true);

    // An agent-authored skill must survive the prune.
    store.skillUpsert({
      name: "agent-note",
      description: "Written by Nine.",
      content: "Body.",
      source: SkillSourceAgent,
      tags: null,
    } as Skill);

    rmSync(path.join(dir, "deploy-checklist.md"));
    await seedUserSkills(store, null, dir);

    const [, found] = store.skillGet("deploy-checklist");
    expect(found).toBe(false);
    const [, agentFound] = store.skillGet("agent-note");
    expect(agentFound).toBe(true);
  });

  // An unconfigured or absent directory is a no-op — it must not be read as
  // "the operator wants zero user skills" and prune the store.
  it("absent dir does not prune", async () => {
    const store = await seedTestStore();
    const dir = tempDir();
    writeSkillFile(dir, "deploy-checklist.md", validSkill);
    await seedUserSkills(store, null, dir);

    for (const absent of ["", path.join(dir, "nope")]) {
      await seedUserSkills(store, null, absent);
      const [, found] = store.skillGet("deploy-checklist");
      expect(found).toBe(true);
    }
  });
});

// R-ROLE.7: a user role is operator-authored, so its structural flags are
// honored like a built-in's — while an agent-authored one stays restrictive.
describe("role trust", () => {
  it("user role is trusted, agent role is not", async () => {
    const store = await seedTestStore();
    const roleBody = "role:\n  tools: [shell]\n  delegates: true\n  persists: true\n---\n\nBody.\n";

    store.skillUpsert({
      name: "user-role",
      description: "Operator role.",
      content: "---\nname: user-role\n" + roleBody,
      source: SkillSourceUser,
      tags: null,
    } as Skill);
    store.skillUpsert({
      name: "agent-role",
      description: "Agent role.",
      content: "---\nname: agent-role\n" + roleBody,
      source: SkillSourceAgent,
      tags: null,
    } as Skill);

    const reg = newRoleRegistry(store, "");

    const user = reg.resolve("user-role");
    expect(user.delegates).toBe(true);
    expect(user.persists).toBe(true);
    const agent = reg.resolve("agent-role");
    expect(agent.delegates).toBe(false);
    expect(agent.persists).toBe(false);
    // Both still narrow tools — trust affects structure, never the allowlist.
    expect(user.allTools).toBe(false);
    expect(agent.allTools).toBe(false);
  });
});
