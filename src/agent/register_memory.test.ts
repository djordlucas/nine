import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerMemoryTools } from "./register_memory.js";
import { registerSkillTools } from "./register_skills.js";
import { open as openStore, type Store } from "../memory/db.js";
import "../memory/kv.js";
import "../memory/vectors.js";
import "../memory/skills.js";
import { embedderFunc } from "../embed/embedder.js";
import { MemoriesNamespace } from "../memory/vectors.js";
import { SkillSourceBuiltin, SkillSourceUser, type Skill } from "../memory/skills.js";

const stores: Store[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function newTestStore(): Promise<Store> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-regmem-"));
  dirs.push(dir);
  const store = await openStore(path.join(dir, "test.db"));
  stores.push(store);
  return store;
}

describe("skill_write", () => {
  it("embeds and persists", async () => {
    const store = await newTestStore();
    const d = new Dispatcher();
    registerSkillTools(d, store, embedderFunc(async () => [1]), null);

    const res = await d.dispatch(undefined, "skill_write", {
      name: "s",
      description: "does stuff",
      content: "body",
    });
    expect(res.output).toBe("ok");

    // Content is persisted and readable.
    const rd = await d.dispatch(undefined, "skill_read", { name: "s" });
    expect(rd.output).toBe("body");

    // Description is embedded for semantic retrieval.
    const results = store.vectorQuery("skills", [1], 1);
    expect(results.length).toBeGreaterThan(0);
  });

  it("refuses a built-in skill", async () => {
    const store = await newTestStore();
    store.skillUpsert({ name: "core", description: "", tags: null, source: SkillSourceBuiltin } as Skill);
    const d = new Dispatcher();
    registerSkillTools(d, store, null, null);

    await expect(
      d.dispatch(undefined, "skill_write", { name: "core", description: "x", content: "y" }),
    ).rejects.toThrow();
  });

  // A user skill is file-backed and operator-owned, so Nine may not overwrite
  // or modify it either — a runtime write would be undone by the next boot's
  // reseed and would let the agent edit the operator's intent (R-SKILL.2).
  it("refuses a user skill on write and modify", async () => {
    const store = await newTestStore();
    store.skillUpsert({
      name: "ops-runbook",
      description: "Operator's runbook.",
      tags: null,
      content: "original",
      source: SkillSourceUser,
    } as Skill);
    const d = new Dispatcher();
    registerSkillTools(d, store, null, null);

    await expect(
      d.dispatch(undefined, "skill_write", { name: "ops-runbook", description: "x", content: "y" }),
    ).rejects.toThrow();
    await expect(
      d.dispatch(undefined, "skill_modify", { name: "ops-runbook", content: "y" }),
    ).rejects.toThrow();

    const [sk, found] = store.skillGet("ops-runbook");
    expect(found).toBe(true);
    expect(sk.content).toBe("original");
  });
});

describe("memory_set indexing", () => {
  it("mirrors into the shared pool and memory_delete removes the mirror", async () => {
    const store = await newTestStore();
    const d = new Dispatcher();

    // A deterministic embedder so the query below is an exact hit.
    const vec = [1, 0, 0];
    registerMemoryTools(d, store, embedderFunc(async () => vec), [], true /* indexMemories */);

    await d.dispatch(undefined, "memory_set", { key: "pref", value: "user runs Postgres" });

    // The memory is mirrored into the shared pool, keyed by the KV key.
    let got = store.vectorQuery(MemoriesNamespace, vec, 5);
    expect(got).toHaveLength(1);
    expect(got[0]!.key).toBe("pref");

    // memory_delete removes the mirror so the pool stays in sync.
    await d.dispatch(undefined, "memory_delete", { key: "pref" });
    got = store.vectorQuery(MemoriesNamespace, vec, 5);
    expect(got).toHaveLength(0);
  });

  it("does not index when disabled", async () => {
    const store = await newTestStore();
    const d = new Dispatcher();
    registerMemoryTools(d, store, embedderFunc(async () => [1, 0, 0]), [], false);
    await d.dispatch(undefined, "memory_set", { key: "pref", value: "v" });
    expect(store.vectorQuery(MemoriesNamespace, [1, 0, 0], 5)).toHaveLength(0);
  });
});

describe("memory_delete protection", () => {
  it("refuses a protected key and keeps it", async () => {
    const store = await newTestStore();
    const d = new Dispatcher();
    registerMemoryTools(d, store, null, ["self/"], false);

    store.set("self/capabilities", "can do things");
    await expect(d.dispatch(undefined, "memory_delete", { key: "self/capabilities" })).rejects.toThrow();

    // Key must still exist.
    const [val, found] = store.get("self/capabilities");
    expect(found).toBe(true);
    expect(val).not.toBe("");
  });

  it("deletes an unprotected key", async () => {
    const store = await newTestStore();
    const d = new Dispatcher();
    registerMemoryTools(d, store, null, ["self/"], false);

    store.set("user/pref", "dark mode");
    await expect(d.dispatch(undefined, "memory_delete", { key: "user/pref" })).resolves.toBeTruthy();

    const [, found] = store.get("user/pref");
    expect(found).toBe(false);
  });
});
