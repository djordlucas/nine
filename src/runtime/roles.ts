import { log } from "../util/logger.js";
// nine/skills is ported to src/skills (skills.go → skills.ts).
import * as skills from "../skills/skills.js";
import { type RoleCatalog, type RoleInfo } from "../agent/register_roles.js";
import type { Skill } from "../memory/skills.js";
import { SkillSourceAgent, SkillSourceUser } from "../memory/skills.js";

// Role names with structural meaning. OrchestratorRole is the root
// session-follower every conversation runs; DefaultLeafRoleName is the leaf
// spawned when a delegation names no role (overridable via
// roles.default_leaf).
export const AnalystRole = "analyst";
export const OrchestratorRole = "orchestrator";
export const DefaultLeafRoleName = "executor";
export const ReflectionRole = "reflection";
export const PursueRole = "pursue";
// ProcessRole is the lean role of a process Nine writes: no tools.
export const ProcessRole = "process";

// DefaultMaxDelegationDepth is the depthGuard seed: how many delegation hops
// a root worker's subtree may make (spec/contracts/roles.md R-ROLE.6). It reproduces
// the old `depth < 2` rule.
export const DefaultMaxDelegationDepth = 2;

// Role is a worker kind: persona + enforced tool boundary + structural
// wiring (adr/roles-design.md §2). It subsumes the old depth-based gating and the
// sessionWorker/sub-agent fork of identity. Persists and Profile describe the
// worker shell a role runs in (session worker vs ephemeral leaf); they are
// realized by the daemon's session machinery, not by the loop builder.
export interface Role {
  name: string;
  description: string;

  // systemPrompt is the role's persona (the backing skill's body). Empty
  // means fall back to LoopConfig.SystemPrompt (R-ROLE.3).
  systemPrompt: string;

  // allTools grants every available tool; otherwise tools is a strict
  // allowlist enforced at both the advertised list and the dispatcher
  // (R-ROLE.4). A role can only narrow the daemon's tool surface (R-ROLE.5).
  allTools: boolean;
  tools: string[] | null;

  delegates: boolean; // run_agent/run_agents/workflow_*/goal_create tools (was: depth < 2)
  spawnsGoals: boolean; // background pursue-session spawn fn (was: depth == 0)
  persists: boolean; // checkpointing session worker vs ephemeral leaf
  interactive: boolean; // HITL-eligible; effective only when the caller is interactive
  profile: string[] | null; // routine kinds; empty ⇒ ephemeral leaf

  // ownsGoal marks a pursue-shell session that steers its own goal: it grants
  // the goal self-management tools (goal_get/goal_list/goal_update_status/
  // goal_update_status) regardless of the role's own allowlist, exactly as
  // gap_report is always granted (adr/predefined-agents-design.md §3.1). It is
  // conferred by the shell (the daemon), not declared in a role skill, and is
  // a root-only structural flag — ResolveLeaf strips it.
  ownsGoal: boolean;

  // conversation marks a root session a person drives. It is what grants the
  // process tools, filtered by the role's allowlist: a process session's
  // turns are its process's, and a sub-agent's task is finite. Conferred by
  // the shell like OwnsGoal, never declared by a role skill.
  conversation: boolean;
  // processSession marks a process's session. It holds tool_write only when
  // its role grants it, never by the shell (process_revision.go).
  processSession: boolean;
}

// roleSkillStore is the slice of the memory store the registry needs to
// resolve store-backed role skills. Nil-able (tests, storeless builders).
export interface roleSkillStore {
  skillGet(name: string): [Skill, boolean];
  skillsBySource(source: string): Skill[];
}

// storeRoleSources are the skill sources the registry scans for delegatable
// role skills, in precedence order after the built-ins.
export const storeRoleSources = [SkillSourceUser, SkillSourceAgent];

// RoleRegistry resolves role names to Roles. Built-in roles come from the
// embedded role skills (skills/roles/*.md) at construction; agent-authored
// role skills are looked up in the store at resolve time, so a skill_write
// takes effect on the next delegation with no refresh hook (R-ROLE.9).
export class RoleRegistry {
  builtins: Map<string, Role> = new Map();
  store: roleSkillStore | null;
  // defaultLeafRole is the Go field `defaultLeaf`, renamed because the accessor
  // DefaultLeaf() ports to a defaultLeaf() method, which cannot share the name.
  defaultLeafRole: string;

  constructor(store: roleSkillStore | null, defaultLeaf: string) {
    this.store = store;
    this.defaultLeafRole = defaultLeaf !== "" ? defaultLeaf : DefaultLeafRoleName;
  }

  // Resolve maps a role name to its Role. Empty or unknown names resolve to the
  // default leaf role, never an error — the system degrades to pre-role
  // behavior (R-ROLE.9). Agent-authored skills whose content carries a role
  // block resolve as purely restrictive leaf roles (R-ROLE.7).
  resolve(name: string): Role {
    if (name === "") {
      name = this.defaultLeafRole;
    }
    const builtin = this.builtins.get(name);
    if (builtin !== undefined) {
      return builtin;
    }
    if (this.store !== null) {
      try {
        const [sk, found] = this.store.skillGet(name);
        if (found && storeRoleSources.includes(sk.source)) {
          const parsed = skills.parse(sk.content ?? "");
          if (parsed.role != null) {
            return roleFromSkill(sk.name, sk.description, parsed.content, parsed.role, trustedRoleSource(sk.source));
          }
        }
      } catch {
        // a store read failure resolves to the default leaf below, as an error would in Go
      }
    }
    if (name !== this.defaultLeafRole) {
      log.warn("unknown role, using default leaf", "role", name, "default", this.defaultLeafRole);
    }
    const leaf = this.builtins.get(this.defaultLeafRole) ?? this.builtins.get(DefaultLeafRoleName)!;
    return leaf;
  }

  // ResolveLeaf resolves name for a spawned child: root-only structural flags
  // are ignored — a delegated worker never persists, never raises its own
  // ask_human, and never spawns goal sessions, whatever role it runs (R-ROLE.9).
  // interactive=false here governs ask_human only; approval gates reach a child
  // through its parent's gateCtx, not this flag (R-HITL.5).
  resolveLeaf(name: string): Role {
    const role = { ...this.resolve(name) };
    role.spawnsGoals = false;
    role.persists = false;
    role.interactive = false;
    role.ownsGoal = false;
    role.profile = null;
    return role;
  }

  // LeafRoles returns the names of every delegatable leaf role, built-ins first
  // then store-backed, each group sorted by name.
  leafRoles(): string[] {
    const leaves = this.leafRoleDescriptions();
    return leaves.map((l) => l.name);
  }

  // LeafRoleDescriptions returns every delegatable leaf role (non-persisting,
  // non-goal-spawning) with its description, for rendering the run_agent role
  // enum (R-ROLE.8). Built-ins come first, then store-backed role skills; both
  // groups are sorted by name so the rendered tool schema is stable across
  // boots. A store role may not shadow a built-in.
  leafRoleDescriptions(): LeafRole[] {
    const builtins: LeafRole[] = [];
    const stored: LeafRole[] = [];
    const seen: Record<string, boolean> = {};

    for (const [name, role] of this.builtins) {
      if (name === AnalystRole) {
        // Internal prompt-fragment role (M4): borrowed for the no-tool
        // analysis pass, never a delegation target — keep it off the
        // run_agent surface.
        continue;
      }
      seen[name] = true;
      if (!role.persists && !role.spawnsGoals) {
        builtins.push({ name, description: role.description });
      }
    }

    if (this.store !== null) {
      for (const source of storeRoleSources) {
        let roleSkills: Skill[];
        try {
          roleSkills = this.store.skillsBySource(source);
        } catch (err) {
          log.warn("list role skills", "source", source, "err", err);
          continue;
        }
        for (const sk of roleSkills) {
          if (seen[sk.name] || sk.name === AnalystRole) {
            continue;
          }
          const parsed = skills.parse(sk.content ?? "");
          if (parsed.role == null) {
            continue; // a plain knowledge skill, not a role
          }
          // Structural flags are honored per R-ROLE.7 — agent-authored
          // roles are purely restrictive, so they are always leaves.
          const role = roleFromSkill(sk.name, sk.description, parsed.content, parsed.role, trustedRoleSource(sk.source));
          if (role.persists || role.spawnsGoals) {
            continue;
          }
          seen[sk.name] = true;
          stored.push({ name: sk.name, description: sk.description });
        }
      }
    }

    sortLeaves(builtins);
    sortLeaves(stored);
    return [...builtins, ...stored];
  }

  // DefaultLeaf returns the role a delegation with no (or an unknown) role name
  // resolves to (roles.default_leaf; R-ROLE.9). (The field is defaultLeafRole
  // because this method takes the defaultLeaf() name.)
  defaultLeaf(): string {
    return this.defaultLeafRole;
  }

  // RoleInfos returns every resolvable role with its allowlist, for the
  // role_list/role_search tools (adr/orchestrator-board.md §2.2.1). Built-ins
  // first, then store-backed role skills, each group sorted by name.
  roleInfos(): RoleInfo[] {
    const out: RoleInfo[] = [];
    for (const [name, role] of this.builtins) {
      out.push({
        name,
        description: role.description,
        all_tools: role.allTools,
        tools: role.tools ?? undefined,
        delegates: role.delegates,
        leaf: !role.persists && !role.spawnsGoals && name !== AnalystRole,
        spawns_goals: role.spawnsGoals,
        persists: role.persists,
        interactive: role.interactive,
      });
    }
    out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (this.store !== null) {
      const stored: RoleInfo[] = [];
      const seen: Record<string, boolean> = {};
      for (const name of this.builtins.keys()) {
        seen[name] = true;
      }
      for (const source of storeRoleSources) {
        let roleSkills: Skill[];
        try {
          roleSkills = this.store.skillsBySource(source);
        } catch (err) {
          log.warn("list role skills", "source", source, "err", err);
          continue;
        }
        for (const sk of roleSkills) {
          if (seen[sk.name] || sk.name === AnalystRole) {
            continue;
          }
          const parsed = skills.parse(sk.content ?? "");
          if (parsed.role == null) {
            continue;
          }
          const role = roleFromSkill(sk.name, sk.description, parsed.content, parsed.role, trustedRoleSource(sk.source));
          seen[sk.name] = true;
          stored.push({
            name: sk.name,
            description: sk.description,
            all_tools: role.allTools,
            tools: role.tools ?? undefined,
            delegates: role.delegates,
            leaf: !role.persists && !role.spawnsGoals,
            spawns_goals: role.spawnsGoals,
            persists: role.persists,
            interactive: role.interactive,
          });
        }
      }
      stored.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      out.push(...stored);
    }
    return out;
  }

  // RoleEnum renders the leaf-role list for the `role` field on
  // run_agent/run_agents (R-ROLE.8) as "name — description" pairs, marking the
  // default leaf. Returns "" when the registry has no leaf roles, letting the
  // caller keep its static fallback text.
  roleEnum(): string {
    const leaves = this.leafRoleDescriptions();
    if (leaves.length === 0) {
      return "";
    }
    // Entries are separated by " | " and name/description by ": ". Role
    // descriptions routinely contain em-dashes and semicolons, so neither of
    // those can serve as a separator without reading ambiguously.
    let b = "One of: ";
    for (let i = 0; i < leaves.length; i++) {
      const l = leaves[i]!;
      if (i > 0) {
        b += " | ";
      }
      b += l.name;
      if (l.name === this.defaultLeafRole) {
        b += " (default)";
      }
      const desc = l.description.trim().replace(/\.$/, "");
      if (desc !== "") {
        b += ": " + desc;
      }
    }
    b += ".";
    return b;
  }
}

// NewRoleRegistry builds a registry from the embedded built-in role skills.
// store may be null (agent-authored roles then never resolve). defaultLeaf
// names the role used when a delegation names none or an unknown one; empty
// falls back to DefaultLeafRoleName. Synchronous like the Go original, so the
// skills port's defaults() is expected to be synchronous too (Go reads the
// embed.FS synchronously).
export function newRoleRegistry(store: roleSkillStore | null, defaultLeaf: string): RoleRegistry {
  const r = new RoleRegistry(store, defaultLeaf);
  let defaults: skills.Skill[];
  try {
    defaults = skills.defaults();
  } catch (err) {
    log.error("load built-in role skills", "err", err);
    defaults = [];
  }
  for (const sk of defaults) {
    if (sk.role == null) {
      continue;
    }
    r.builtins.set(sk.name, roleFromSkill(sk.name, sk.description, sk.content, sk.role, true));
  }
  // The executor must always exist — it is the backward-compat anchor every
  // unknown delegation degrades to. Synthesize a minimal one if the embedded
  // role skills are ever broken, so resolution can never dead-end.
  if (!r.builtins.has(DefaultLeafRoleName)) {
    log.error("embedded executor role missing; synthesizing fallback");
    r.builtins.set(DefaultLeafRoleName, {
      name: DefaultLeafRoleName, description: "", systemPrompt: "",
      allTools: true, tools: null, delegates: true, spawnsGoals: false,
      persists: false, interactive: false, profile: null,
      ownsGoal: false, conversation: false, processSession: false,
    });
  }
  return r;
}

// (skills.defaults() is called synchronously; if the skills port makes it
// async, this function becomes async and builder.ts adapts.)

// roleFromSkill converts a skill with a role block into a Role. Structural
// flags are honored only for trusted (operator-authored: built-in or user)
// skills; agent-authored role skills are forced to leaf defaults so a role can
// never be an escalation path (R-ROLE.7).
export function roleFromSkill(
  name: string,
  description: string,
  body: string,
  spec: skills.RoleSpec,
  trusted: boolean,
): Role {
  const role: Role = {
    name,
    description,
    systemPrompt: body,
    allTools: spec.allTools,
    tools: spec.tools,
    delegates: false,
    spawnsGoals: false,
    persists: false,
    interactive: false,
    profile: null,
    ownsGoal: false,
    conversation: false,
    processSession: false,
  };
  if (trusted) {
    role.delegates = spec.delegates;
    role.spawnsGoals = spec.spawnsGoals;
    role.persists = spec.persists;
    role.interactive = spec.interactive;
    role.profile = spec.profile;
  }
  return role;
}

// LeafRole is one delegation-target role as surfaced to the model on
// run_agent/run_agents (R-ROLE.8): the name it passes and the one-line
// description it chooses by.
export interface LeafRole {
  name: string;
  description: string;
}

// roleCatalog adapts the registry to the agent package's RoleCatalog.
export class roleCatalog implements RoleCatalog {
  reg: RoleRegistry;
  constructor(reg: RoleRegistry) {
    this.reg = reg;
  }
  roles(): RoleInfo[] {
    return this.reg.roleInfos();
  }
}

function sortLeaves(l: LeafRole[]): void {
  l.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// trustedRoleSource reports whether role skills from this source may set
// structural flags (R-ROLE.7). Agent-authored roles are purely restrictive;
// operator-authored ones are trusted like built-ins.
export function trustedRoleSource(source: string): boolean {
  return trustedRoleSources.includes(source);
}

// trustedRoleSources are the skill sources whose role blocks may set
// structural flags (R-ROLE.7). A user skill comes from a file the operator
// mounted — the same trust level as editing nine.toml — so it is trusted like
// a built-in. An agent-authored one is written by Nine at runtime and stays
// purely restrictive: defining a role must never become an escalation path.
export const trustedRoleSources = [SkillSourceUser];
