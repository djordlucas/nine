import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerSkillTools } from "./register_skills.js";
import { open as openStore, type Store } from "../memory/db.js";
import "../memory/skills.js"; // installs skillGet/skillUpsert on Store
import { embedderFunc } from "../embed/embedder.js";
import { SkillSourceBuiltin, type Skill } from "../memory/skills.js";

const stores: Store[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function skillDispatcher(): Promise<{ d: Dispatcher; store: Store }> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-skills-"));
  dirs.push(dir);
  const store = await openStore(path.join(dir, "test.db"));
  stores.push(store);
  const d = new Dispatcher();
  const e = embedderFunc(async () => [1]);
  registerSkillTools(d, store, e, null);
  return { d, store };
}

// skill_list returns the stored skills as JSON.
describe("skill_list", () => {
  it("returns the stored skills as JSON", async () => {
    const { d } = await skillDispatcher();

    // Empty to start.
    const res = await d.dispatch(undefined, "skill_list", undefined);
    expect(res.output.trim()).toBe("[]");

    await d.dispatch(undefined, "skill_write", {
      name: "deploy",
      description: "how to deploy",
      content: "steps",
    });
    const after = await d.dispatch(undefined, "skill_list", undefined);
    expect(after.output).toContain("deploy");
    expect(after.output).toContain("how to deploy");
  });
});

// skill_modify merges into an existing agent skill (new content, preserved
// description), errors on an unknown skill, and refuses a built-in.
describe("skill_modify", () => {
  it("merges, refuses unknown and built-in skills", async () => {
    const { d, store } = await skillDispatcher();

    // Unknown skill → error.
    await expect(d.dispatch(undefined, "skill_modify", { name: "ghost", content: "x" })).rejects.toThrow();

    // Create an agent skill, then modify only its content.
    await d.dispatch(undefined, "skill_write", {
      name: "notes",
      description: "orig desc",
      content: "v1",
    });
    await d.dispatch(undefined, "skill_modify", { name: "notes", content: "v2" });
    const rd = await d.dispatch(undefined, "skill_read", { name: "notes" });
    expect(rd.output).toBe("v2");
    // Description is preserved when not supplied (merge semantics).
    const [sk] = store.skillGet("notes");
    expect(sk.description).toBe("orig desc");

    // A built-in skill cannot be modified.
    store.skillUpsert({ name: "core", description: "", tags: null, content: "x", source: SkillSourceBuiltin } as Skill);
    await expect(d.dispatch(undefined, "skill_modify", { name: "core", content: "y" })).rejects.toThrow();
  });
});
