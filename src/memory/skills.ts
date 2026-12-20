// Ported from internal/memory/skills.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store } from "./db.js";
import { nowText } from "./time.js";
import { patchClass } from "../util/patch.js";

// Skill source values. Built-in skills are seeded from the binary and user
// skills from the operator's skills directory; both are immutable at runtime,
// their files being the source of truth. Agent skills are authored by Nine
// itself and may be updated via skill_write/skill_modify.
export const SkillSourceBuiltin = "builtin";
export const SkillSourceUser = "user";
export const SkillSourceAgent = "agent";

// SkillSourceImmutable reports whether skills from this source are read-only
// to the agent. Both file-backed sources are: a runtime write would be
// silently undone by the next boot's reseed, and for user skills it would also
// let Nine edit the operator's intent (spec/contracts/skills.md R-SKILL.2).
export function skillSourceImmutable(source: string): boolean {
  return source === SkillSourceBuiltin || source === SkillSourceUser;
}

// Skill is one row of the skills table. Wire type: the json tag names are kept
// (snake_case), omitempty → optional. tags is string[] | null because a Go nil
// slice marshals to null, and JSON.parse("null") yields null here.
export interface Skill {
  name: string;
  description: string;
  tags: string[] | null;
  content?: string; // omitempty
  source: string;
}

// zeroSkill is the Go Skill{} zero value returned on a miss.
function zeroSkill(): Skill {
  return { name: "", description: "", tags: null, source: "" };
}

// parseTags is Go's `_ = json.Unmarshal([]byte(tags), &sk.Tags)`: the error is
// ignored and a failed parse leaves the Go zero (nil) slice.
function parseTags(raw: string): string[] | null {
  try {
    return JSON.parse(raw) as string[] | null;
  } catch {
    return null;
  }
}

declare module "./db.js" {
  interface Store {
    // SkillUpsert inserts or replaces a skill by name.
    skillUpsert(sk: Skill): void;
    // SkillGet returns (skill, true) if found, or (zero, false) if not.
    skillGet(name: string): [Skill, boolean];
    // SkillList returns all skills (without content), sorted by name.
    skillList(): Skill[];
    // SkillListJSON returns SkillList as a JSON array string (for LLM tool output).
    skillListJSON(): string;
    // SkillsBySource returns all skills with the given source, content included,
    // sorted by name.
    skillsBySource(source: string): Skill[];
    // SkillNamesBySource returns the names of all skills with the given source
    // (null when none, as a Go nil slice).
    skillNamesBySource(source: string): string[] | null;
    // SkillDelete removes a skill by name.
    skillDelete(name: string): void;
  }
}

// SkillUpsert inserts or replaces a skill by name.
patchClass(() => Store, "skillUpsert", function (this: Store, sk: Skill): void {
  // Go json.Marshal(nil slice) is "null"; JSON.stringify(null) is too.
  const tags = JSON.stringify(sk.tags);
  this.db.exec(
    `INSERT INTO skills(name, description, tags, content, source, updated_at)
		 VALUES(?,?,?,?,?,?)
		 ON CONFLICT(name) DO UPDATE SET
		   description=excluded.description, tags=excluded.tags,
		   content=excluded.content, source=excluded.source,
		   updated_at=excluded.updated_at`,
    sk.name,
    sk.description,
    tags,
    sk.content ?? "", // Go binds the zero string, not NULL
    sk.source,
    nowText(),
  );
});

// SkillGet returns (skill, true) if found, or (zero, false) if not.
patchClass(() => Store, "skillGet", function (this: Store, name: string): [Skill, boolean] {
  let row: unknown[];
  try {
    row = this.db
      .queryRow(`SELECT name, description, tags, content, source FROM skills WHERE name = ?`, name)
      .scan();
  } catch (e) {
    if (e === ErrNoRows) return [zeroSkill(), false];
    throw e;
  }
  const [n, description, tags, content, source] = row as [string, string, string, string, string];
  const sk: Skill = { name: n, description, tags: parseTags(tags), source };
  if (content !== "") sk.content = content; // omitempty
  return [sk, true];
});

// SkillList returns all skills (without content), sorted by name.
patchClass(() => Store, "skillList", function (this: Store,): Skill[] {
  const rows = this.db.query(`SELECT name, description, tags, source FROM skills ORDER BY name`);
  const skills: Skill[] = []; // Go: skills := []Skill{} — never nil
  try {
    while (rows.next()) {
      const [n, description, tags, source] = rows.scan() as [string, string, string, string];
      skills.push({ name: n, description, tags: parseTags(tags), source });
    }
    const err = rows.err();
    if (err) throw err;
  } finally {
    rows.close();
  }
  return skills;
});

// SkillListJSON returns SkillList as a JSON array string (for LLM tool output).
patchClass(() => Store, "skillListJSON", function (this: Store,): string {
  return JSON.stringify(this.skillList());
});

// SkillsBySource returns all skills with the given source, content included,
// sorted by name. Use SkillNamesBySource when only the names are needed — this
// one carries every body and is meant for callers that must parse frontmatter
// (the role registry).
patchClass(() => Store, "skillsBySource", function (this: Store, source: string): Skill[] {
  const rows = this.db.query(
    `SELECT name, description, tags, content, source FROM skills WHERE source = ? ORDER BY name`,
    source,
  );
  const skills: Skill[] = [];
  try {
    while (rows.next()) {
      const [n, description, tags, content, src] = rows.scan() as [string, string, string, string, string];
      const sk: Skill = { name: n, description, tags: parseTags(tags), source: src };
      if (content !== "") sk.content = content; // omitempty
      skills.push(sk);
    }
    const err = rows.err();
    if (err) throw err;
  } finally {
    rows.close();
  }
  return skills;
});

// SkillNamesBySource returns the names of all skills with the given source.
patchClass(() => Store, "skillNamesBySource", function (this: Store, source: string): string[] | null {
  const rows = this.db.query(`SELECT name FROM skills WHERE source = ? ORDER BY name`, source);
  let names: string[] | null = null; // Go: var names []string — nil when none
  try {
    while (rows.next()) {
      const [n] = rows.scan() as [string];
      (names ??= []).push(n);
    }
    const err = rows.err();
    if (err) throw err;
  } finally {
    rows.close();
  }
  return names;
});

// SkillDelete removes a skill by name.
patchClass(() => Store, "skillDelete", function (this: Store, name: string): void {
  this.db.exec(`DELETE FROM skills WHERE name = ?`, name);
});
