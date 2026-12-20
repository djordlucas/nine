/**
 * Port of nine/skills/skills.go. Holds Nine's built-in skills, embedded into
 * the binary at build time in Go. These are the curated, immutable defaults:
 * they are seeded into the memory store on every boot and cannot be modified
 * at runtime. Nine can still author and update its own skills — those live
 * only in the store.
 *
 * A skill MAY carry a `role:` frontmatter block (spec/contracts/roles.md
 * R-ROLE.1); such a skill is also a role: its body is the role's persona and
 * the block declares the role's tool boundary and structural wiring. Built-in
 * role skills live under roles/.
 *
 * The Go `//go:embed *.md roles/*.md` becomes a read of the copied
 * ninev2/skills/ directory at runtime (../../skills relative to this module —
 * the same layout whether running from src/ or dist/, like docindex's DirFs
 * over ../docs).
 *
 * To change a built-in skill, edit its markdown file in skills/ — no rebuild
 * needed in the port.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// defaultsDir is the port of the go:embed defaultsFS: the markdown tree at
// the repo root (skills/*.md and skills/roles/*.md).
const defaultsDir = fileURLToPath(new URL("../../skills/", import.meta.url));

// Skill is one parsed built-in skill: frontmatter metadata plus markdown body.
// (Go struct with unexported-json fields → camelCase internal interface; role
// is null when the skill declares no role: block.)
export interface Skill {
  name: string;
  description: string;
  tags: string[] | null;
  content: string;
  role: RoleSpec | null; // non-nil when the skill declares a role: block
}

// RoleSpec is the parsed `role:` frontmatter block of a skill (docs/roles.md
// R-ROLE.1). A skill carrying one is also a role: the skill body becomes the
// role's persona (R-ROLE.3) and this block declares its tool boundary and
// structural wiring. Structural flags are honored only for built-in skills
// (R-ROLE.7).
export interface RoleSpec {
  allTools: boolean; // tools: "*" or tools key omitted (R-ROLE.2)
  tools: string[] | null; // strict allowlist when allTools is false
  delegates: boolean; // gets run_agent/run_agents/workflow_*/goal_* tools
  spawnsGoals: boolean; // gets the background pursue-session spawn fn
  persists: boolean; // checkpointing worker (sessionWorker) vs ephemeral leaf
  interactive: boolean; // eligible for HITL tools (effective only with an interactive caller)
  profile: string[] | null; // routine kinds; empty ⇒ ephemeral leaf, no stages
}

// compareNames sorts directory entries by filename, as Go's fs.ReadDir /
// os.ReadDir do (Node's readdir does not guarantee order, so sort explicitly
// to keep seed order stable across boots).
function compareNames(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

// Defaults parses and returns all built-in skills from the skills/ directory,
// including the role skills under roles/. Synchronous like the Go original
// (which reads the embed.FS synchronously) — runtime/roles.ts relies on that;
// fs errors throw (Go returns them as the error result).
export function defaults(): Skill[] {
  const out: Skill[] = [];
  for (const dir of [".", "roles"]) {
    const entries = fs.readdirSync(path.join(defaultsDir, dir), { withFileTypes: true });
    entries.sort(compareNames);
    for (const e of entries) {
      if (e.isDirectory() || !e.name.endsWith(".md")) {
        continue;
      }
      const rel = dir === "." ? e.name : dir + "/" + e.name;
      const b = fs.readFileSync(path.join(defaultsDir, rel), "utf8");
      const s = parse(b);
      if (s.name === "") {
        s.name = e.name.replace(/\.md$/, "");
      }
      out.push(s);
    }
  }
  return out;
}

// builtinNames returns the set of built-in skill names. User-supplied skills
// may not claim one of these: built-ins are reseeded from the binary on every
// boot, so a same-named user skill would be silently clobbered.
export function builtinNames(): Record<string, boolean> {
  const all = defaults();
  const names: Record<string, boolean> = {};
  for (const s of all) {
    names[s.name] = true;
  }
  return names;
}

// parse splits a skill markdown document into frontmatter metadata (name,
// description, tags, optional role block) and its body. A document without a
// leading `---` block is treated as all body. A malformed role block never
// fails the parse — unrecognized lines are skipped and the skill degrades to
// a plain knowledge skill (adr/roles-design.md §10).
export function parse(raw: string): Skill {
  const s: Skill = { name: "", description: "", tags: null, content: "", role: null };
  if (!raw.startsWith("---\n")) {
    s.content = raw;
    return s;
  }
  // Go: strings.Cut(raw[4:], "\n---") — "---\n" is 4 bytes/chars, so slice(4)
  // drops the opening fence; the cut lands on the first "\n---".
  const rest = raw.slice(4);
  const cut = rest.indexOf("\n---");
  if (cut === -1) {
    s.content = raw;
    return s;
  }
  const front = rest.slice(0, cut);
  const after = rest.slice(cut + 4);
  let inRole = false;
  let sawTools = false;
  for (const line of joinBracketLines(front.split("\n"))) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    const indented = line.length > 0 && (line[0] === " " || line[0] === "\t");
    if (!indented) {
      inRole = false;
    }
    // Go: strings.Cut(trimmed, ":") — first colon splits key from value.
    const ci = trimmed.indexOf(":");
    if (ci === -1) {
      continue;
    }
    const k = trimmed.slice(0, ci).trim();
    const v = trimmed.slice(ci + 1).trim();
    if (indented) {
      if (inRole && s.role !== null) {
        switch (k) {
          case "tools":
            sawTools = true;
            if (isWildcard(v)) {
              s.role.allTools = true;
            } else {
              s.role.tools = parseList(v);
            }
            break;
          case "delegates":
            s.role.delegates = v === "true";
            break;
          case "spawns_goals":
            s.role.spawnsGoals = v === "true";
            break;
          case "persists":
            s.role.persists = v === "true";
            break;
          case "interactive":
            s.role.interactive = v === "true";
            break;
          case "profile":
            s.role.profile = parseList(v);
            break;
        }
      }
      continue;
    }
    switch (k) {
      case "name":
        s.name = v;
        break;
      case "description":
        s.description = v;
        break;
      case "tags":
        s.tags = parseList(v);
        break;
      case "role":
        s.role = {
          allTools: false,
          tools: null,
          delegates: false,
          spawnsGoals: false,
          persists: false,
          interactive: false,
          profile: null,
        };
        inRole = true;
        sawTools = false;
        break;
    }
  }
  // tools omitted with a role block present means all tools (R-ROLE.2).
  if (s.role !== null && !sawTools) {
    s.role.allTools = true;
  }
  s.content = after.startsWith("\n") ? after.slice(1) : after;
  return s;
}

// isWildcard reports whether v is the `"*"` tools value (R-ROLE.2), allowing
// bare and quoted forms, with optional surrounding whitespace.
function isWildcard(v: string): boolean {
  // Go: strings.TrimSpace(strings.Trim(strings.TrimSpace(v), `"'`)) == "*" —
  // Trim strips every leading/trailing quote char in the cutset.
  return v.trim().replace(/^["']+|["']+$/g, "").trim() === "*";
}

// parseList parses a `[a, b, c]` frontmatter list into its trimmed elements.
// Returns null (Go nil slice) when the list is empty.
function parseList(v: string): string[] | null {
  // Go: strings.Trim(v, "[] ") — strips leading/trailing '[', ']', ' '.
  v = v.replace(/^[\[\] ]+|[\[\] ]+$/g, "");
  let out: string[] | null = null;
  for (let t of v.split(",")) {
    // Go: strings.Trim(strings.TrimSpace(t), `"'`)
    t = t.trim().replace(/^["']+|["']+$/g, "");
    if (t !== "") {
      (out ??= []).push(t);
    }
  }
  return out;
}

// joinBracketLines merges frontmatter lines whose `[…]` list value spans
// multiple lines into a single line, so parseList sees the whole list.
function joinBracketLines(lines: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    const open = line.indexOf("[");
    if (open !== -1 && !line.slice(open).includes("]")) {
      while (i + 1 < lines.length) {
        i++;
        line += " " + lines[i]!.trim();
        if (lines[i]!.includes("]")) {
          break;
        }
      }
    }
    out.push(line);
  }
  return out;
}
