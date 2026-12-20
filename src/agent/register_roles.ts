// Port of internal/agent/register_roles.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs } from "./workspace.js";

// Role discovery tools (adr/orchestrator-board.md §2.2.1): the orchestrator
// picks a worker role per task, so it must be able to list and search the role
// registry the way tool_list/tool_search cover the tool catalog.

/** RoleToolNames are the role discovery tools, in the order they are advertised. */
export const RoleToolNames = ["role_list", "role_search"];

/**
 * RoleInfo is one role as the catalog reports it: enough for a caller to pick
 * a worker role — name, description, and what it may do. Wire field names are
 * the Go json tags verbatim.
 */
export interface RoleInfo {
  name: string;
  description?: string;
  all_tools: boolean;
  tools?: string[];
  delegates: boolean;
  /**
   * Leaf marks a delegatable leaf role (adr/agents-concept.md A6, Q16): a
   * board task's role must be one of these.
   */
  leaf: boolean;
  /** The remaining structural flags, so the Builder UI can edit a role without losing them (adr/agents-concept.md A8, Q23). */
  spawns_goals: boolean;
  persists: boolean;
  interactive: boolean;
}

/** RoleCatalog is the role registry as the tools see it. Implemented in internal/runtime over RoleRegistry. */
export interface RoleCatalog {
  roles(): RoleInfo[];
}

export const roleToolDefs: llm.ToolDef[] = [
  {
    name: "role_list",
    displayName: "List Roles",
    description:
      "List every role that can be delegated to (the run_agent role choices), with each one's description and tool allowlist. Use it to see what worker kinds exist before dispatching.",
    input_schema: schema(`{"type":"object","properties":{}}`),
  },
  {
    name: "role_search",
    displayName: "Search Roles",
    description:
      'Search roles by name, description or tool — e.g. "shell" finds the roles that can run shell commands. Returns matching roles with their allowlists, so you can pick the narrowest role that fits a task.',
    input_schema: schema(
      `{"type":"object","required":["query"],"properties":{"query":{"type":"string","description":"What the role must be able to do, in a few words."}}}`,
    ),
  },
];

/** RoleToolDefs returns the role discovery tools' definitions. */
export function RoleToolDefs(): llm.ToolDef[] {
  return roleToolDefs;
}

/** RegisterRoleTools registers the role discovery tools named in names into d. */
export function registerRoleTools(d: Dispatcher, cat: RoleCatalog, names: string[]): void {
  try {
    for (const name of names) {
      switch (name) {
        case "role_list":
          d.handlers["role_list"] = () => JSON.stringify(cat.roles());
          break;
        case "role_search":
          d.handlers["role_search"] = (_signal, args) => {
            const req = decodeArgs<{ query: string }>(args);
            if (req === null) {
              throw new Error("role_search: json: cannot unmarshal value into Go value of type struct");
            }
            const q = (req.query ?? "").trim().toLowerCase();
            if (q === "") {
              throw new Error("role_search: query is required");
            }
            const hits: RoleInfo[] = [];
            for (const r of cat.roles()) {
              const hay = (r.name + " " + (r.description ?? "") + " " + (r.tools ?? []).join(" ")).toLowerCase();
              if (hay.includes(q)) {
                hits.push(r);
              }
            }
            return JSON.stringify(hits);
          };
          break;
      }
    }
  } finally {
    for (const name of RoleToolNames) {
      if (!names.includes(name)) {
        delete d.handlers[name];
      }
    }
  }
}
