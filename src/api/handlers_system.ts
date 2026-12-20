// Ported from internal/api/handlers_system.go.
//
// Health, status, notifications, skills, session attach, and the bundled
// documentation and specification endpoints.
import * as apigen from "./apigen/api.gen.js";
import * as protocol from "../protocol/index.js";
import { docs, spec, type Bundle } from "../docindex/index.js";
import { Server } from "./server.js";
import { derefBool, errNotFound, errorBody, page } from "./strict.js";
import { paginate } from "./params.js";
import { decodeList, toNotification, type wireNotification } from "./wire.js";
import { ptrIfPositive } from "./handlers_conversations.js";
import { nonEmpty, nonNil } from "./handlers_journal.js";
import { patchClass } from "../util/patch.js";

declare module "./server.js" {
  interface Server {
    getHealth(ctx: AbortSignal | undefined, request: apigen.GetHealthRequestObject): Promise<apigen.GetHealthResponseObject>;
    getStatus(ctx: AbortSignal | undefined, request: apigen.GetStatusRequestObject): Promise<apigen.GetStatusResponseObject>;
    getConfig(ctx: AbortSignal | undefined, request: apigen.GetConfigRequestObject): Promise<apigen.GetConfigResponseObject>;
    listMemory(ctx: AbortSignal | undefined, request: apigen.ListMemoryRequestObject): Promise<apigen.ListMemoryResponseObject>;
    getMemoryValue(ctx: AbortSignal | undefined, request: apigen.GetMemoryValueRequestObject): Promise<apigen.GetMemoryValueResponseObject>;
    setMemoryValue(ctx: AbortSignal | undefined, request: apigen.SetMemoryValueRequestObject): Promise<apigen.SetMemoryValueResponseObject>;
    deleteMemoryValue(ctx: AbortSignal | undefined, request: apigen.DeleteMemoryValueRequestObject): Promise<apigen.DeleteMemoryValueResponseObject>;
    getSelfModel(ctx: AbortSignal | undefined, request: apigen.GetSelfModelRequestObject): Promise<apigen.GetSelfModelResponseObject>;
    listNotifications(ctx: AbortSignal | undefined, request: apigen.ListNotificationsRequestObject): Promise<apigen.ListNotificationsResponseObject>;
    listSkills(ctx: AbortSignal | undefined, request: apigen.ListSkillsRequestObject): Promise<apigen.ListSkillsResponseObject>;
    getSkill(ctx: AbortSignal | undefined, request: apigen.GetSkillRequestObject): Promise<apigen.GetSkillResponseObject>;
    attachSession(ctx: AbortSignal | undefined, request: apigen.AttachSessionRequestObject): Promise<apigen.AttachSessionResponseObject>;
    listDocs(ctx: AbortSignal | undefined, request: apigen.ListDocsRequestObject): Promise<apigen.ListDocsResponseObject>;
    getDocs(ctx: AbortSignal | undefined, request: apigen.GetDocsRequestObject): Promise<apigen.GetDocsResponseObject>;
    listSpec(ctx: AbortSignal | undefined, request: apigen.ListSpecRequestObject): Promise<apigen.ListSpecResponseObject>;
    getSpec(ctx: AbortSignal | undefined, request: apigen.GetSpecRequestObject): Promise<apigen.GetSpecResponseObject>;
  }
}

patchClass(() => Server, "getHealth", async function (this: Server,
  _ctx: AbortSignal | undefined,
  _request: apigen.GetHealthRequestObject,
): Promise<apigen.GetHealthResponseObject> {
  // The probe opens a real socket, so it has to be closed again: health is
  // the most frequently polled endpoint on the server, and leaking one
  // descriptor per call exhausts the process under any liveness probe.
  let cl: protocol.Client | null = null;
  let daemonConnected = false;
  try {
    cl = await this.getDaemonClient();
    daemonConnected = true;
  } catch {
    daemonConnected = false;
  }
  try {
    const status = daemonConnected ? "healthy" : "degraded";
    return {
      status,
      daemon_connected: daemonConnected,
      uptime_seconds: Math.trunc((Date.now() - this.startTime.getTime()) / 1000),
      version: this.version,
    }; // 200
  } finally {
    cl?.close();
  }
});

patchClass(() => Server, "getStatus", async function (this: Server,
  _ctx: AbortSignal | undefined,
  _request: apigen.GetStatusRequestObject,
): Promise<apigen.GetStatusResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let info: protocol.StatusInfo;
    try {
      info = await cl.status();
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }

    // StatusInfo names plugins but carries no per-plugin detail, so each entry
    // reports only what the daemon actually said.
    const plugins: apigen.PluginInfo[] = info.plugins.map((name) => ({
      name,
      loaded: true,
    }));

    return {
      status: "healthy",
      version: this.version,
      uptime: info.uptime,
      active_sessions: info.agents.length,
      max_running: ptrIfPositive(info.max_running ?? 0),
      plugins,
      provider: nonEmpty(info.provider ?? ""),
      model: nonEmpty(info.model ?? ""),
      instance_name: nonEmpty(info.instance_name ?? ""),
    }; // 200
  } finally {
    cl.close();
  }
});

// getConfig returns the configuration the daemon runs with. The daemon hides
// the credentials; the API server never reads the file itself.
patchClass(() => Server, "getConfig", async function (this: Server,
  _ctx: AbortSignal | undefined,
  _request: apigen.GetConfigRequestObject,
): Promise<apigen.GetConfigResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let view: string;
    try {
      view = await cl.config();
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    return { toml: view }; // 200
  } finally {
    cl.close();
  }
});

// listMemory lists the key-value memory's keys, as the agent's memory_list
// sees them, with their sizes. Values are read one at a time.
patchClass(() => Server, "listMemory", async function (this: Server,
  _ctx: AbortSignal | undefined,
  _request: apigen.ListMemoryRequestObject,
): Promise<apigen.ListMemoryResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let list: protocol.MemoryEntry[];
    try {
      list = await cl.memoryList();
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    const out: apigen.MemoryListResponse = {
      entries: list.map((e) => ({
        key: e.key,
        bytes: e.bytes,
        updated_at: nonEmpty(e.updated_at ?? ""),
      })),
    };
    return out; // 200
  } finally {
    cl.close();
  }
});

// getMemoryValue reads one key of the key-value memory.
patchClass(() => Server, "getMemoryValue", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetMemoryValueRequestObject,
): Promise<apigen.GetMemoryValueResponseObject> {
  if (request.params.key === "") {
    return errorBody("invalid_request", "missing key", null); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let v: protocol.MemoryValue;
    try {
      v = await cl.memoryGet(request.params.key);
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", (err as Error).message, { key: request.params.key }); // 404
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    return { key: v.key, value: v.value }; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "getSelfModel", async function (this: Server,
  _ctx: AbortSignal | undefined,
  _request: apigen.GetSelfModelRequestObject,
): Promise<apigen.GetSelfModelResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let model: protocol.SelfModelEntry[];
    try {
      model = await cl.selfModel();
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    return {
      entries: model.map((e) => ({ key: e.key, value: e.value })),
    }; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "listNotifications", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListNotificationsRequestObject,
): Promise<apigen.ListNotificationsResponseObject> {
  const [p, pageErr] = page(request.params.limit, request.params.offset);
  if (pageErr !== null) {
    return errorBody("invalid_request", pageErr.message, null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let raw: string;
    try {
      raw = await cl.listNotifications(derefBool(request.params.all));
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }

    const [rows, decErr] = decodeList<wireNotification>(raw, "notifications");
    if (decErr !== null) {
      return errorBody("server_error", decErr.message, null); // 500
    }

    const notifications = (rows ?? []).map((row) => toNotification(row));
    const [data, pagination] = paginate(notifications, p);
    return { data, pagination }; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "listSkills", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListSkillsRequestObject,
): Promise<apigen.ListSkillsResponseObject> {
  const [p, pageErr] = page(request.params.limit, request.params.offset);
  if (pageErr !== null) {
    return errorBody("invalid_request", pageErr.message, null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let rows: protocol.SkillInfo[];
    try {
      rows = await cl.listSkills();
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    const skills: apigen.SkillInfo[] = rows.map((sk) => ({
      name: sk.name,
      description: nonEmpty(sk.description),
      tags: nonNil(sk.tags),
      source: sk.source as apigen.SkillInfoSource,
    }));
    const [data, pagination] = paginate(skills, p);
    return { data, pagination }; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "getSkill", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetSkillRequestObject,
): Promise<apigen.GetSkillResponseObject> {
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
        return errorBody("not_found", "skill not found", { name: request.name }); // 404
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    return {
      name: sk.name,
      description: sk.description,
      tags: sk.tags,
      source: sk.source as apigen.SkillDetailSource,
      content: sk.content,
    }; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "attachSession", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.AttachSessionRequestObject,
): Promise<apigen.AttachSessionResponseObject> {
  if (request.body == null || request.body.agent_id === "") {
    return errorBody("invalid_request", "agent_id is required", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let result: protocol.AttachResult;
    try {
      result = await cl.attach(request.body.agent_id);
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", "session not found", { agent_id: request.body.agent_id }); // 404
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }

    return {
      agent_id: result.agentId,
      name: result.name,
      role: result.role,
      instance_name: result.instanceName,
      pending_response: result.pendingResponse,
      replay_events: toAnySlice(result.replayEvents),
      history: toAnySlice(result.history),
    }; // 200
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "listDocs", async function (this: Server,
  _ctx: AbortSignal | undefined,
  _request: apigen.ListDocsRequestObject,
): Promise<apigen.ListDocsResponseObject> {
  let topics: string[];
  try {
    topics = await topicNames(docs());
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  }
  return { topics }; // 200
});

patchClass(() => Server, "getDocs", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetDocsRequestObject,
): Promise<apigen.GetDocsResponseObject> {
  if (request.topic === "") {
    return errorBody("invalid_request", "missing topic", null); // 400
  }

  const [content, ok] = await readTopic(docs(), request.topic);
  if (!ok) {
    return errorBody("not_found", "documentation topic not found", { topic: request.topic }); // 404
  }

  return { topic: request.topic, content }; // 200
});

patchClass(() => Server, "listSpec", async function (this: Server,
  _ctx: AbortSignal | undefined,
  _request: apigen.ListSpecRequestObject,
): Promise<apigen.ListSpecResponseObject> {
  let topics: string[];
  try {
    topics = await topicNames(spec());
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  }
  return { topics }; // 200
});

patchClass(() => Server, "getSpec", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetSpecRequestObject,
): Promise<apigen.GetSpecResponseObject> {
  if (request.topic === "") {
    return errorBody("invalid_request", "missing topic", null); // 400
  }

  const [content, ok] = await readTopic(spec(), request.topic);
  if (!ok) {
    return errorBody("not_found", "specification topic not found", { topic: request.topic }); // 404
  }

  return { topic: request.topic, content }; // 200
});

// topicNames lists a bundle's addressable topic names. Both bundles are
// embedded at build time, so this needs no daemon.
export async function topicNames(bundle: Bundle): Promise<string[]> {
  const topics = await bundle.topics();
  return topics.map((t) => t.name);
}

// readTopic resolves a topic name to its Markdown body. Resolve accepts both
// the short name and an explicit relative path such as "contracts/api".
export async function readTopic(bundle: Bundle, topic: string): Promise<[string, boolean]> {
  const [p, ok] = await bundle.resolve(topic);
  if (!ok) {
    return ["", false];
  }
  try {
    const body = await bundle.fs.readFile(p);
    return [new TextDecoder().decode(body), true];
  } catch {
    return ["", false];
  }
}

// toPluginInfo maps a daemon plugin roster entry to the API representation.
export function toPluginInfo(p: protocol.PluginStatus): apigen.PluginInfo {
  const info: apigen.PluginInfo = {
    name: p.name,
    loaded: p.loaded,
    disabled: p.disabled ?? false,
  };
  if (p.source !== "") {
    info.source = p.source;
  }
  if (p.tools !== undefined && p.tools.length > 0) {
    info.tools = p.tools;
  }
  if (p.error !== undefined && p.error !== "") {
    info.error = p.error;
  }
  return info;
}

// toAnySlice widens a typed slice for the attach transcript, which the document
// types as opaque: the wire messages are a protocol detail the API does not
// re-describe. A nil slice still yields an empty (non-null) list, as Go's
// make([]any, 0, 0) does.
export function toAnySlice<T>(list: T[] | null | undefined): unknown[] {
  return [...(list ?? [])];
}

// setMemoryValue writes one key of the key-value memory (operator-only;
// adr/agents-concept.md A8) — the same store row memory_set writes in a turn.
patchClass(() => Server, "setMemoryValue", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.SetMemoryValueRequestObject,
): Promise<apigen.SetMemoryValueResponseObject> {
  if (request.body == null || request.body.key === "") {
    return errorBody("invalid_request", "missing key", null); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    try {
      await cl.memorySet(request.body.key, request.body.value);
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    return { key: request.body.key, value: request.body.value }; // 200
  } finally {
    cl.close();
  }
});

// deleteMemoryValue deletes one key of the key-value memory (operator-only;
// adr/agents-concept.md A8).
patchClass(() => Server, "deleteMemoryValue", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.DeleteMemoryValueRequestObject,
): Promise<apigen.DeleteMemoryValueResponseObject> {
  if (request.params.key === "") {
    return errorBody("invalid_request", "missing key", null); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    try {
      await cl.memoryDelete(request.params.key);
    } catch (err) {
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    return { message: "deleted " + request.params.key }; // 200
  } finally {
    cl.close();
  }
});
