import fs from "node:fs/promises";
import { log } from "../util/logger.js";
// nine/skills is ported to src/skills (skills.go → skills.ts, validate.go → validate.ts).
import * as skills from "../skills/skills.js";
import * as skillvalidate from "../skills/validate.js";
import type { Embedder } from "../embed/embedder.js";
import type { Store } from "../memory/db.js";
import { SkillSourceBuiltin, SkillSourceUser, type Skill } from "../memory/skills.js";

// SeedSkills loads the built-in skills embedded in the binary into the store,
// marking them as immutable (source=builtin) and (re-)embedding each
// description for semantic retrieval. It runs on every boot: the binary is the
// single source of truth for built-in skills, so editing a skill file and
// rebuilding updates the store, and removing one prunes it (agent-authored
// skills are left untouched). embedder may be null to skip embedding.
export async function seedSkills(store: Store, embedder: Embedder | null): Promise<void> {
  const defaults = await skills.defaults();

  const seeded: Record<string, boolean> = {};
  for (const sk of defaults) {
    seeded[sk.name] = true;
    const memSkill: Skill = {
      name: sk.name,
      description: sk.description,
      tags: sk.tags,
      content: sk.content,
      source: SkillSourceBuiltin,
    };
    store.skillUpsert(memSkill);
    if (embedder != null && sk.description !== "") {
      try {
        const vec = await embedder.embed(undefined, sk.description);
        store.vectorStore("skills:" + sk.name, "skills", sk.name, vec); // errors ignored, as in Go
      } catch {
        //nolint:errcheck
      }
    }
  }

  // Prune built-ins that no longer ship in the binary. Agent-authored skills
  // (source=agent) are never touched here.
  const existing = store.skillNamesBySource(SkillSourceBuiltin) ?? [];
  for (const name of existing) {
    if (seeded[name]) {
      continue;
    }
    store.skillDelete(name);
    try {
      store.vectorDelete("skills:" + name); //nolint:errcheck
    } catch {
      //nolint:errcheck
    }
  }

  log.info("seeded built-in skills", "count", defaults.length);
}

// SeedUserSkills loads operator-supplied skills and roles from dir into the
// store as source=user, and prunes user skills whose files are gone. Like
// SeedSkills it runs on every boot: the directory is the source of truth, so
// editing a file and restarting updates the store and deleting one removes it.
// Agent-authored and built-in skills are never touched.
//
// Discovery is boot-only — there is no watcher. A malformed or colliding file
// is skipped with a logged reason rather than failing the boot, so one typo in
// one skill cannot take the daemon down. embedder may be null to skip embedding.
//
// An empty or nonexistent dir is a no-op, so this is safe to call
// unconditionally.
export async function seedUserSkills(store: Store, embedder: Embedder | null, dir: string): Promise<void> {
  // An unconfigured or absent directory means the operator is not using the
  // feature: do nothing, and in particular do not prune — there is no
  // desired state to reconcile against. An existing but *empty* directory is
  // different: it says "no user skills", so pruning must still run below.
  if (dir === "") {
    return;
  }
  try {
    await fs.stat(dir);
  } catch (err) {
    if (typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw err;
  }

  const loaded = await skillvalidate.loadDir(dir);

  const builtins = await skills.builtinNames();

  const seeded: Record<string, boolean> = {};
  let skipped = 0;
  for (const l of loaded) {
    if (!l.valid()) {
      skipped++;
      for (const e of l.errs) {
        log.error("skipping invalid user skill", "path", l.path, "err", e);
      }
      continue;
    }
    if (builtins[l.name]) {
      // R-SKILL.2: built-ins win. Overriding one is not supported —
      // the next boot would reseed over it anyway.
      skipped++;
      log.error("skipping user skill: name collides with a built-in", "path", l.path, "name", l.name);
      continue;
    }
    if (seeded[l.name]) {
      // Two files claiming one name (e.g. foo.md and roles/foo.md).
      skipped++;
      log.error("skipping user skill: duplicate name", "path", l.path, "name", l.name);
      continue;
    }

    seeded[l.name] = true;
    const memSkill: Skill = {
      name: l.name,
      description: l.description,
      tags: l.tags,
      content: l.content,
      source: SkillSourceUser,
    };
    store.skillUpsert(memSkill);
    if (embedder != null && l.description !== "") {
      try {
        const vec = await embedder.embed(undefined, l.description);
        store.vectorStore("skills:" + l.name, "skills", l.name, vec); //nolint:errcheck
      } catch {
        //nolint:errcheck
      }
    }
  }

  // Prune user skills whose files are gone. Scoped to source=user, so
  // built-in and agent-authored skills are unaffected.
  const existing = store.skillNamesBySource(SkillSourceUser) ?? [];
  for (const name of existing) {
    if (seeded[name]) {
      continue;
    }
    store.skillDelete(name);
    try {
      store.vectorDelete("skills:" + name); //nolint:errcheck
    } catch {
      //nolint:errcheck
    }
  }

  log.info("seeded user skills", "dir", dir, "count", Object.keys(seeded).length, "skipped", skipped);
}
