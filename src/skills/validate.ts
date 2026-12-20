/**
 * Port of nine/skills/validate.go — the strict validation gate for
 * operator-supplied skill files (parse itself stays infallible by design).
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import { parse, type RoleSpec, type Skill } from "./skills.js";

// NamePattern is the required shape of a skill name: lowercase letters,
// digits, and single interior hyphens. It is also the file's basename, so it
// stays portable across filesystems and safe to use as a store key.
export const NamePattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;

// MaxDescriptionLen bounds a description. Descriptions are surfaced in
// skill_list and, for roles, concatenated into the run_agent tool schema
// (R-ROLE.8), so an essay here costs every delegating turn context it needs
// for actual work.
export const MaxDescriptionLen = 200;

// KnownRoutineKinds are the routine kinds a role's profile may name. A profile
// naming anything else would silently never run.
export const KnownRoutineKinds: string[] = ["active", "pursue", "idle-reflection"];

// ErrNotMarkdown is thrown by loadFile for a path that is not a .md file.
export const ErrNotMarkdown = new Error("not a .md file");

// validate checks a parsed skill against the documented format
// (spec/contracts/skills.md R-SKILL.1). It returns every problem found, not
// just the first, so a user fixing a file sees the whole list at once.
//
// Validation applies to operator-supplied skills only. Parse itself stays
// infallible by design (adr/roles-design.md §10): a malformed built-in degrades to
// a plain knowledge skill rather than breaking boot. validate is the stricter
// gate we can apply to files a human is actively editing.
export function validate(s: Skill): Error[] {
  const errs: Error[] = [];

  if (s.name === "") {
    errs.push(new Error("name is required (frontmatter `name:` or the filename)"));
  } else if (!NamePattern.test(s.name)) {
    // Go %q ≈ JSON.stringify for the names that reach here.
    errs.push(new Error(`name ${JSON.stringify(s.name)} must be lowercase letters, digits, and single hyphens (e.g. "data-wrangler")`));
  }

  if (s.description.trim() === "") {
    // Without a description the skill is invisible: skill_list shows it as
    // a bare name and there is nothing to embed for retrieval.
    errs.push(new Error("description is required — it is what skill_list shows and what gets embedded for retrieval"));
  } else if (Buffer.byteLength(s.description, "utf8") > MaxDescriptionLen) {
    // Go len(s) counts bytes, not chars.
    errs.push(new Error(`description is ${Buffer.byteLength(s.description, "utf8")} characters; keep it under ${MaxDescriptionLen}`));
  }

  // A role skill MAY have an empty body: that is the documented way to say
  // "use the daemon's system prompt as this role's persona" (R-ROLE.3), and
  // three built-in roles rely on it. A non-role skill with no body is just
  // an empty note.
  if (s.role === null && s.content.trim() === "") {
    errs.push(new Error("body is empty — a skill needs instructions under the frontmatter"));
  }

  if (s.role !== null) {
    errs.push(...validateRole(s.role));
  }
  return errs;
}

// validateRole checks the `role:` frontmatter block. Tool names are
// deliberately NOT checked here: the core-intercepted tools (memory_*,
// skill_*, file_*) are not registered with the plugin manager, so any
// name-based check at seed time would reject valid allowlists. An unknown tool
// in an allowlist is already harmless — it is dropped at build time.
function validateRole(r: RoleSpec): Error[] {
  const errs: Error[] = [];

  // An empty tools list is NOT an error: a tool-less role is a legitimate
  // pattern (the built-in analyst role is exactly that — a pure reasoning
  // persona with `tools: ""`).
  for (const tool of r.tools ?? []) {
    if (/[ \t]/.test(tool)) {
      errs.push(new Error(`tool name ${JSON.stringify(tool)} contains whitespace — write the list as [a, b, c]`));
    }
  }
  for (const kind of r.profile ?? []) {
    if (!KnownRoutineKinds.includes(kind)) {
      errs.push(new Error(`profile names unknown routine kind ${JSON.stringify(kind)} (known: ${KnownRoutineKinds.join(", ")})`));
    }
  }
  return errs;
}

// loadFile reads and parses one skill file, defaulting the name to the file's
// basename when the frontmatter omits it. It does not validate; callers pair
// it with validate so they control how failures are reported.
export async function loadFile(filePath: string): Promise<Skill> {
  if (!filePath.endsWith(".md")) {
    throw ErrNotMarkdown;
  }
  const b = await fsp.readFile(filePath, "utf8");
  const s = parse(b);
  if (s.name === "") {
    // Go: strings.TrimSuffix(filepath.Base(path), ".md")
    s.name = path.basename(filePath, ".md");
  }
  return s;
}

// isReadme reports whether name is a README, which loadDir skips. Documenting
// your own skills directory is the obvious thing to do, and without this the
// README would parse as a nameless, descriptionless skill and log a validation
// error on every boot.
function isReadme(name: string): boolean {
  // Go: strings.EqualFold(name, "README.md")
  return name.toLowerCase() === "readme.md";
}

// LoadedSkill is one skill read from a directory, with the path it came from
// so callers can report problems against a file the user can open. It carries
// the Skill fields at the top level (the Go embedded struct promotes them).
export class LoadedSkill {
  name = "";
  description = "";
  tags: string[] | null = null;
  content = "";
  role: RoleSpec | null = null;
  path = "";
  // errs are the validation failures for this file; empty means valid.
  errs: Error[] = [];

  constructor(init?: Partial<LoadedSkill>) {
    if (init !== undefined) {
      Object.assign(this, init);
    }
  }

  // valid reports whether the skill passed validation.
  valid(): boolean {
    return this.errs.length === 0;
  }
}

// isNotExist is Go's os.IsNotExist.
function isNotExist(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === "ENOENT";
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

// loadDir reads skills from dir, mirroring the built-in layout: `*.md` at the
// top level plus `roles/*.md`. Every file found is returned — valid or not —
// so the caller can log each rejection against its path. A missing dir is not
// an error; it means the operator has not created one.
export async function loadDir(dir: string): Promise<LoadedSkill[]> {
  if (dir === "") {
    return [];
  }
  let info;
  try {
    info = await fsp.stat(dir);
  } catch (err) {
    if (isNotExist(err)) {
      return [];
    }
    throw err;
  }
  if (!info.isDirectory()) {
    throw new Error(`${dir} is not a directory`);
  }

  const out: LoadedSkill[] = [];
  for (const sub of [".", "roles"]) {
    const p = sub === "." ? dir : path.join(dir, sub);
    let entries;
    try {
      entries = await fsp.readdir(p, { withFileTypes: true });
    } catch (err) {
      if (isNotExist(err)) {
        continue; // no roles/ subdirectory is fine
      }
      throw err;
    }
    // Go's os.ReadDir returns entries sorted by filename.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (e.isDirectory() || !e.name.endsWith(".md") || isReadme(e.name)) {
        continue;
      }
      const full = path.join(p, e.name);
      try {
        const s = await loadFile(full);
        out.push(new LoadedSkill({ ...s, path: full, errs: validate(s) }));
      } catch (err) {
        out.push(new LoadedSkill({ path: full, errs: [asError(err)] }));
      }
    }
  }
  return out;
}
