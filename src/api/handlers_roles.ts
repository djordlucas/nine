// Ported from internal/api/handlers_roles.go.
//
// The role registry (adr/orchestrator-board.md §2.2.1): what the UI's agent
// picker lists and what validates a conversation's requested role.
//
// Go methods on *Server are ported as methods on Server by interface merging +
// prototype assignment (the sibling handlers_*.ts pattern). The apigen
// request/response types are hand-written stand-ins until the generated module
// lands (TS2307).
import * as apigen from "./apigen/api.gen.js"; // TS2307 until apigen lands
import * as protocol from "../protocol/index.js";
// nine/skills is ported to src/skills (skills.go → skills.ts).
import * as skills from "../skills/skills.js";
import { Server } from "./server.js";
import { derefBool, errNotFound, errorBody } from "./strict.js";
import { patchClass } from "../util/patch.js";

declare module "./server.js" {
  interface Server {
    listRoles(ctx: AbortSignal | undefined, request: apigen.ListRolesRequestObject): Promise<apigen.ListRolesResponseObject>;
    createRole(ctx: AbortSignal | undefined, request: apigen.CreateRoleRequestObject): Promise<apigen.CreateRoleResponseObject>;
    updateRole(ctx: AbortSignal | undefined, request: apigen.UpdateRoleRequestObject): Promise<apigen.UpdateRoleResponseObject>;
    deleteRole(ctx: AbortSignal | undefined, request: apigen.DeleteRoleRequestObject): Promise<apigen.DeleteRoleResponseObject>;
  }
}

patchClass(() => Server, "listRoles", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListRolesRequestObject,
): Promise<apigen.ListRolesResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const roles = await cl.rolesList();
    const out: apigen.RoleInfo[] = roles.map((r) => roleInfoOf(r));
    return { data: out }; // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

// --- operator role writes (adr/agents-concept.md A8, Q23) ---
//
// A role is a catalog skill carrying a `role:` frontmatter block
// (docs/roles.md R-ROLE.1), so the REST role endpoints compose that Markdown
// and go through the same skill store writes as everything else — one store,
// two front doors. The daemon enforces source ownership (builtin/user roles
// are read-only); its refusal maps to 400.

// renderRoleSkill composes the Markdown document of a role skill. The body is
// the role's persona (R-ROLE.3): the description doubles as it.
export function renderRoleSkill(
  name: string,
  description: string,
  allTools: boolean,
  tools: string[],
  delegates: boolean,
  spawnsGoals: boolean,
  persists: boolean,
  interactive: boolean,
): string {
  let b = "";
  b += "---\n";
  b += "name: " + name + "\n";
  if (description !== "") {
    b += "description: " + description + "\n";
  }
  b += "tags: [role]\n";
  b += "role:\n";
  if (allTools) {
    b += '  tools: "*"\n';
  } else if (tools.length > 0) {
    b += "  tools: [" + tools.join(", ") + "]\n";
  } else {
    b += "  tools: []\n";
  }
  b += `  delegates: ${delegates}\n`; // Go fmt %t renders true/false the same way
  b += `  spawns_goals: ${spawnsGoals}\n`;
  b += `  persists: ${persists}\n`;
  b += `  interactive: ${interactive}\n`;
  b += "---\n";
  if (description !== "") {
    b += description + "\n";
  } else {
    b += "Role " + name + ".\n";
  }
  return b;
}

// roleInfoOf renders one wire RoleInfo as the API's RoleInfo.
export function roleInfoOf(r: protocol.RoleInfo): apigen.RoleInfo {
  const ri: apigen.RoleInfo = {
    name: r.name,
    all_tools: r.all_tools,
    delegates: r.delegates,
    leaf: r.leaf,
    spawns_goals: r.spawns_goals,
    persists: r.persists,
    interactive: r.interactive,
  };
  if (r.description) {
    ri.description = r.description;
  }
  if (r.tools && r.tools.length > 0) {
    ri.tools = r.tools;
  }
  return ri;
}

// findRole returns the registry entry for name, or a 404-mapped error.
async function findRole(cl: protocol.Client, name: string): Promise<protocol.RoleInfo> {
  const roles = await cl.rolesList();
  for (const r of roles) {
    if (r.name === name) {
      return r;
    }
  }
  throw new Error("role not found: " + name);
}

patchClass(() => Server, "createRole", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.CreateRoleRequestObject,
): Promise<apigen.CreateRoleResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const body = request.body;
    if (body == null || body.name.trim() === "") {
      return errorBody("invalid_request", "name is required", null); // 400
    }
    const allTools = body.all_tools === true;
    const tools = body.tools ?? [];
    if (!allTools && tools.length === 0) {
      return errorBody("invalid_request", "a role needs all_tools or a non-empty tools allowlist", null); // 400
    }
    const desc = body.description ?? "";
    const name = body.name.trim();
    const content = renderRoleSkill(
      name,
      desc,
      allTools,
      tools,
      derefBool(body.delegates),
      derefBool(body.spawns_goals),
      derefBool(body.persists),
      derefBool(body.interactive),
    );
    try {
      await cl.skillCreate(name, desc, ["role"], content);
    } catch (err) {
      return errorBody("invalid_request", (err as Error).message, null); // 400
    }
    let role: protocol.RoleInfo;
    try {
      role = await findRole(cl, name);
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    return roleInfoOf(role); // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "updateRole", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.UpdateRoleRequestObject,
): Promise<apigen.UpdateRoleResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    // The role lives in its skill's frontmatter: read, patch, re-render.
    let sk: protocol.SkillDetail;
    try {
      sk = await cl.getSkill(request.name);
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", "role not found", { name: request.name }); // 404
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    const parsed = skills.parse(sk.content);
    if (parsed.role === null) {
      return errorBody("invalid_request", "skill " + request.name + " has no role block — not a role", null); // 400
    }
    const role = parsed.role;
    let desc = parsed.description;
    const body = request.body;
    if (body == null) {
      return errorBody("invalid_request", "nothing to update", { name: request.name }); // 400
    }
    if (body.description != null) {
      desc = body.description;
    }
    if (body.all_tools != null) {
      role.allTools = body.all_tools;
    }
    if (body.tools != null) {
      role.tools = body.tools;
    }
    if (body.delegates != null) {
      role.delegates = body.delegates;
    }
    if (body.spawns_goals != null) {
      role.spawnsGoals = body.spawns_goals;
    }
    if (body.persists != null) {
      role.persists = body.persists;
    }
    if (body.interactive != null) {
      role.interactive = body.interactive;
    }
    const content = renderRoleSkill(
      request.name,
      desc,
      role.allTools,
      role.tools ?? [],
      role.delegates,
      role.spawnsGoals,
      role.persists,
      role.interactive,
    );
    try {
      await cl.skillUpdate(request.name, { description: desc, content });
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", "role not found", { name: request.name }); // 404
      }
      return errorBody("invalid_request", (err as Error).message, null); // 400
    }
    let updated: protocol.RoleInfo;
    try {
      updated = await findRole(cl, request.name);
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    return roleInfoOf(updated); // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "deleteRole", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.DeleteRoleRequestObject,
): Promise<apigen.DeleteRoleResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let sk: protocol.SkillDetail;
    try {
      sk = await cl.getSkill(request.name);
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", "role not found", { name: request.name }); // 404
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    if (skills.parse(sk.content).role === null) {
      return errorBody("invalid_request", "skill " + request.name + " has no role block — not a role", null); // 400
    }
    try {
      await cl.skillDelete(request.name);
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", "role not found", { name: request.name }); // 404
      }
      return errorBody("invalid_request", (err as Error).message, null); // 400
    }
    return { message: "deleted " + request.name }; // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});
