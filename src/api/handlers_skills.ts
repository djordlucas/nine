// Ported from internal/api/handlers_skills.go.
//
// Operator skill writes (adr/agents-concept.md A8, Q23): the Builder UI's
// CRUD over the same store rows the model's skill_write/skill_modify tools
// write — one store, two front doors. The daemon enforces the source-ownership
// rules (builtin/user skills are read-only); its refusal maps to 400 here.
//
// Go methods on *Server are ported as methods on Server by interface merging +
// prototype assignment (the sibling handlers_*.ts pattern). The apigen
// request/response types are hand-written stand-ins until the generated module
// lands (TS2307).
import * as apigen from "./apigen/api.gen.js"; // TS2307 until apigen lands
import * as protocol from "../protocol/index.js";
import { Server } from "./server.js";
import { errNotFound, errorBody } from "./strict.js";
import { patchClass } from "../util/patch.js";

declare module "./server.js" {
  interface Server {
    createSkill(ctx: AbortSignal | undefined, request: apigen.CreateSkillRequestObject): Promise<apigen.CreateSkillResponseObject>;
    updateSkill(ctx: AbortSignal | undefined, request: apigen.UpdateSkillRequestObject): Promise<apigen.UpdateSkillResponseObject>;
    deleteSkill(ctx: AbortSignal | undefined, request: apigen.DeleteSkillRequestObject): Promise<apigen.DeleteSkillResponseObject>;
  }
}

// skillDetailOf is the API's SkillDetail for one daemon skill row. tags is
// passed as the store holds it (a nil Go slice marshals to null on the wire).
function skillDetailOf(sk: protocol.SkillDetail): apigen.SkillDetail {
  return {
    name: sk.name,
    description: sk.description,
    tags: sk.tags as string[],
    source: sk.source as apigen.SkillDetailSource,
    content: sk.content,
  };
}

patchClass(() => Server, "createSkill", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.CreateSkillRequestObject,
): Promise<apigen.CreateSkillResponseObject> {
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
    const tags = body.tags ?? [];
    const desc = body.description ?? "";
    const sk = await cl.skillCreate(body.name, desc, tags, body.content);
    return skillDetailOf(sk); // 200
  } catch (err) {
    return errorBody("invalid_request", (err as Error).message, null); // 400
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "updateSkill", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.UpdateSkillRequestObject,
): Promise<apigen.UpdateSkillResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const patch: Record<string, unknown> = {};
    const body = request.body;
    if (body != null) {
      if (body.description != null) {
        patch["description"] = body.description;
      }
      if (body.tags != null) {
        patch["tags"] = body.tags;
      }
      if (body.content != null) {
        patch["content"] = body.content;
      }
    }
    if (Object.keys(patch).length === 0) {
      return errorBody("invalid_request", "nothing to update", { name: request.name }); // 400
    }
    const sk = await cl.skillUpdate(request.name, patch);
    return skillDetailOf(sk); // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", "skill not found", { name: request.name }); // 404
    }
    return errorBody("invalid_request", (err as Error).message, null); // 400
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "deleteSkill", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.DeleteSkillRequestObject,
): Promise<apigen.DeleteSkillResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    await cl.skillDelete(request.name);
    return { message: "deleted " + request.name }; // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", "skill not found", { name: request.name }); // 404
    }
    return errorBody("invalid_request", (err as Error).message, null); // 400
  } finally {
    cl.close();
  }
});
