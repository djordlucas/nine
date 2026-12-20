// Port of internal/cli/skills.go.
import { stat } from "node:fs/promises";
import path from "node:path";

import { type Config } from "../config/index.js";
// nine/skills is ported at src/skills (skills.go → skills.ts, validate.go →
// validate.ts); import through the package barrel.
import { builtinNames } from "../skills/index.js";
import { loadDir, loadFile, validate, LoadedSkill } from "../skills/index.js";
import { CLI } from "./commands.js";
import { asError, goErrText, goFprint, goFprintln } from "./index.js";
import { patchClass } from "../util/patch.js";

declare module "./commands.js" {
  interface CLI {
    skillValidate(cfg: Config, path: string): Promise<Error | null>;
  }
}

// SkillValidate checks operator-authored skill and role files against the
// format Nine seeds from (spec/contracts/skills.md R-SKILL.1), reporting every
// problem per file. It runs the same skills.Validate the daemon runs at boot,
// so a file that passes here is a file that will seed.
//
// With no path it validates the configured [skills].user_dir. A path may be a
// single .md file or a directory.
patchClass(() => CLI, "skillValidate", async function (this: CLI, cfg: Config, p: string): Promise<Error | null> {
  let target = p;
  if (target === "") {
    target = cfg.skills.user_dir;
    if (target === "") {
      return new Error("no path given and [skills].user_dir is not set in nine.toml");
    }
  }

  let info;
  try {
    info = await stat(target);
  } catch (e) {
    return asError(e); // Go: if err != nil { return err }
  }

  let loaded: LoadedSkill[];
  if (info.isDirectory()) {
    try {
      loaded = await loadDir(target);
    } catch (e) {
      return asError(e);
    }
    if (loaded.length === 0) {
      goFprint(this.out, "No skill files found in %s\n", target);
      goFprint(this.out, "Expected %s/*.md, with role skills under %s/roles/.\n", target, target);
      return null;
    }
  } else {
    let s;
    try {
      s = await loadFile(target);
    } catch (e) {
      return new Error(`${target}: ${goErrText(e)}`, { cause: e });
    }
    loaded = [new LoadedSkill({ ...s, path: target, errs: validate(s) })];
  }

  // Built-in collisions are a seed-time rejection, so check them here too —
  // otherwise a file passes validation but silently never loads.
  const builtins = builtinNames(); // synchronous like the Go original
  const seen = new Map<string, string>();

  loaded.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)); // sort.Slice by Path

  let bad = 0;
  for (const l of loaded) {
    const errs: Error[] = [...l.errs];
    if (l.name !== "") {
      if (builtins[l.name]) {
        errs.push(new Error(`name ${JSON.stringify(l.name)} collides with a built-in skill; built-ins win, so this file would never load`));
      } else {
        const prev = seen.get(l.name);
        if (prev !== undefined) {
          errs.push(new Error(`name ${JSON.stringify(l.name)} is already claimed by ${prev}`));
        } else {
          seen.set(l.name, l.path);
        }
      }
    }

    const rel = relPath(l.path);
    if (errs.length === 0) {
      const kind = l.role != null ? "role" : "skill";
      goFprint(this.out, "  ok    %s  (%s: %s)\n", rel, kind, l.name);
      continue;
    }
    bad++;
    goFprint(this.out, "  FAIL  %s\n", rel);
    for (const e of errs) {
      goFprint(this.out, "          %v\n", e);
    }
  }

  goFprint(this.out, "\n%d file(s) checked, %d invalid.\n", loaded.length, bad);
  if (bad > 0) {
    // Invalid files are skipped at boot, not fatal — say so, so the user
    // knows the daemon will still start.
    goFprintln(this.out, "Invalid files are skipped at boot; the daemon still starts without them.");
    return new Error(`${bad} skill file(s) failed validation`);
  }
  return null;
});

// relPath shortens a path against the working directory for readable output,
// falling back to the original when that is not possible. Package-internal in
// Go (skills.go), exported here because plugins.go prints manifest paths the
// same way.
export function relPath(p: string): string {
  let wd: string;
  try {
    wd = process.cwd(); // os.Getwd
  } catch {
    return p;
  }
  let rel: string;
  try {
    rel = path.relative(wd, p);
  } catch {
    return p;
  }
  if (rel.length > p.length) {
    return p;
  }
  return rel;
}
