// Ported from internal/api/handlers_tools.go.
//
// Tool and plugin endpoints.
//
// Go methods on *Server are ported as methods on Server by interface merging +
// prototype assignment (the sibling handlers_*.ts pattern). The apigen
// request/response types are hand-written stand-ins until the generated module
// lands (TS2307).
import * as apigen from "./apigen/api.gen.js"; // TS2307 until apigen lands
import * as protocol from "../protocol/index.js";
import { Server } from "./server.js";
import { derefBool, errNotFound, errorBody, page } from "./strict.js";
import { paginate, type pageParams } from "./params.js";
import { toPluginInfo } from "./handlers_system.js";
import { decodeBase64 } from "./handlers_agents.js";
import { patchClass } from "../util/patch.js";

declare module "./server.js" {
  interface Server {
    listTools(ctx: AbortSignal | undefined, request: apigen.ListToolsRequestObject): Promise<apigen.ListToolsResponseObject>;
    getTool(ctx: AbortSignal | undefined, request: apigen.GetToolRequestObject): Promise<apigen.GetToolResponseObject>;
    callTool(ctx: AbortSignal | undefined, request: apigen.CallToolRequestObject): Promise<apigen.CallToolResponseObject>;
    reloadTools(ctx: AbortSignal | undefined, request: apigen.ReloadToolsRequestObject): Promise<apigen.ReloadToolsResponseObject>;
    listPlugins(ctx: AbortSignal | undefined, request: apigen.ListPluginsRequestObject): Promise<apigen.ListPluginsResponseObject>;
    reloadPlugins(ctx: AbortSignal | undefined, request: apigen.ReloadPluginsRequestObject): Promise<apigen.ReloadPluginsResponseObject>;
    installPlugin(ctx: AbortSignal | undefined, request: apigen.InstallPluginRequestObject): Promise<apigen.InstallPluginResponseObject>;
    deleteTool(ctx: AbortSignal | undefined, request: apigen.DeleteToolRequestObject): Promise<apigen.DeleteToolResponseObject>;
    getToolVersions(ctx: AbortSignal | undefined, request: apigen.GetToolVersionsRequestObject): Promise<apigen.GetToolVersionsResponseObject>;
    restoreToolVersion(ctx: AbortSignal | undefined, request: apigen.RestoreToolVersionRequestObject): Promise<apigen.RestoreToolVersionResponseObject>;
  }
}

patchClass(() => Server, "listTools", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListToolsRequestObject,
): Promise<apigen.ListToolsResponseObject> {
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
    const infos = await toolRoster(cl);
    const [data, pagination] = paginate(infos, p);
    return { data, pagination }; // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "getTool", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetToolRequestObject,
): Promise<apigen.GetToolResponseObject> {
  if (request.name === "") {
    return errorBody("invalid_request", "missing tool name", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const infos = await toolRoster(cl);
    for (const t of infos) {
      if (t.name == null || t.name !== request.name) {
        continue;
      }
      return {
        name: t.name,
        description: t.description,
        plugin: t.plugin,
        kind: t.kind,
        loaded: t.loaded,
        generated: t.generated,
        capabilities: t.capabilities,
        input_schema: t.input_schema,
        manifest_path: t.manifest_path,
        deps: t.deps,
        timeout: t.timeout,
      }; // 200
    }
    return errorBody("not_found", "tool not found", { name: request.name }); // 404
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "callTool", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.CallToolRequestObject,
): Promise<apigen.CallToolResponseObject> {
  if (request.name === "") {
    return errorBody("invalid_request", "missing tool name", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    // A tool's arguments are shaped by its own schema, so they pass through as
    // raw JSON. Absent arguments become a JSON null rather than empty bytes,
    // which the wire protocol would reject as malformed.
    let argsRaw: unknown = null;
    if (request.body != null && request.body.args != null) {
      try {
        JSON.stringify(request.body.args); // Go: json.Marshal(request.Body.Args)
        argsRaw = request.body.args;
      } catch {
        return errorBody("invalid_request", "invalid args format", null); // 400
      }
    }

    const liveState = derefBool(request.body?.live_state);

    const output = await cl.callTool(request.name, argsRaw, liveState);
    return { tool_name: request.name, output, success: true }; // 200
  } catch (err) {
    if (errNotFound(err)) {
      return errorBody("not_found", "tool not found", { name: request.name }); // 404
    }
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "reloadTools", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ReloadToolsRequestObject,
): Promise<apigen.ReloadToolsResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    // The sandboxed-tool directory is gone (adr/modular_nine.md 9.10); the only
    // reloadable directory left is the user plugins'.
    await cl.reloadPlugins();
    return {
      message: "user plugins reloaded; the sandboxed-tool tier is removed (adr/modular_nine.md 9.10)",
    }; // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "listPlugins", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ListPluginsRequestObject,
): Promise<apigen.ListPluginsResponseObject> {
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
    const plugins = await cl.listPlugins();
    const infos: apigen.PluginInfo[] = plugins.map((plugin) => toPluginInfo(plugin));
    const [data, pagination] = paginate(infos, p);
    return { data, pagination }; // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

patchClass(() => Server, "reloadPlugins", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ReloadPluginsRequestObject,
): Promise<apigen.ReloadPluginsResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const plugins = await cl.reloadPlugins();
    const infos: apigen.PluginInfo[] = [];
    let loaded = 0;
    let failed = 0;
    for (const plugin of plugins) {
      infos.push(toPluginInfo(plugin));
      if (plugin.loaded) {
        loaded++;
      } else {
        failed++;
      }
    }
    return { message: "plugins reloaded", loaded_count: loaded, failed_count: failed, plugins: infos }; // 200
  } catch (err) {
    return errorBody("server_error", (err as Error).message, null); // 500
  } finally {
    cl.close();
  }
});

// installPlugin lands a plugin's files in [plugins].user_dir and reloads, so
// its tools reach running sessions from their next turn (adr/agents-concept.md
// A7, Q20/Q32). Operator-only: the route sits behind the same auth as every
// write, and no model tool maps to it.
patchClass(() => Server, "installPlugin", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.InstallPluginRequestObject,
): Promise<apigen.InstallPluginResponseObject> {
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    if (request.body == null || Object.keys(request.body.files).length === 0) {
      return errorBody(
        "invalid_request",
        "files is required: relpath → base64 content, one <name>.toml manifest",
        null,
      ); // 400
    }
    const files: Record<string, Uint8Array> = {};
    for (const [name, b64] of Object.entries(request.body.files)) {
      try {
        files[name] = decodeBase64(b64 as string);
      } catch (err) {
        return errorBody("invalid_request", name + " is not base64: " + (err as Error).message, null); // 400
      }
    }
    const plugins = await cl.installPlugin(files);
    const infos: apigen.PluginInfo[] = [];
    let loaded = 0;
    let failed = 0;
    for (const plugin of plugins) {
      infos.push(toPluginInfo(plugin));
      if (plugin.loaded) {
        loaded++;
      } else {
        failed++;
      }
    }
    return {
      message: "plugin installed; running sessions get its tools from the next turn",
      loaded_count: loaded,
      failed_count: failed,
      plugins: infos,
    }; // 200
  } catch (err) {
    return errorBody("invalid_request", (err as Error).message, null); // 400
  } finally {
    cl.close();
  }
});

// toToolInfo builds a tool summary. Capabilities and the input schema are not
// on the wire, so they are left absent.
function toToolInfo(name: string, description: string, plugin: string): apigen.ToolInfo {
  const info: apigen.ToolInfo = {
    name,
    description,
    kind: "plugin",
    loaded: true,
  };
  if (plugin !== "") {
    info.plugin = plugin;
  }
  if (plugin === "core") {
    info.kind = "core";
  }
  return info;
}

// toolRoster is every tool the daemon has, as the agent sees it: the core
// (built-in) and plugin tools with their schemas. The sandboxed tier that used
// to appear here is removed (adr/modular_nine.md 9.10).
async function toolRoster(cl: protocol.Client): Promise<apigen.ToolInfo[]> {
  const tools = await cl.listTools();
  const infos: apigen.ToolInfo[] = [];
  for (const t of tools) {
    const info = toToolInfo(t.name, t.description, t.plugin);
    if (t.input_schema != null) {
      // Go: json.Unmarshal(t.InputSchema, &schema) — the wire value is already
      // parsed here, so it passes through as-is.
      info.input_schema = t.input_schema;
    }
    infos.push(info);
  }
  return infos;
}

// deleteTool deletes a tool Nine wrote. The daemon decides what may be deleted;
// its refusal text says why, and is mapped to a status here.
patchClass(() => Server, "deleteTool", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.DeleteToolRequestObject,
): Promise<apigen.DeleteToolResponseObject> {
  if (request.name === "") {
    return errorBody("invalid_request", "missing tool name", null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const msg = await cl.deleteTool(request.name);
    return { name: request.name, message: msg }; // 200
  } catch (err) {
    const m = (err as Error).message;
    if (errNotFound(err)) {
      return errorBody("not_found", m, { name: request.name }); // 404
    }
    if (m.includes("cannot be deleted")) {
      return errorBody("forbidden", m, { name: request.name }); // 403
    }
    if (m.includes("tool writing is off")) {
      return errorBody("invalid_request", m, null); // 400
    }
    return errorBody("server_error", m, null); // 500
  } finally {
    cl.close();
  }
});

// getToolVersions lists a tool Nine wrote and the versions it keeps.
patchClass(() => Server, "getToolVersions", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetToolVersionsRequestObject,
): Promise<apigen.GetToolVersionsResponseObject> {
  if (request.name === "") {
    return errorBody("invalid_request", "missing tool name", null); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const info = await cl.toolVersions(request.name);
    const previous: apigen.ToolVersion[] = []; // Go: Previous: []apigen.ToolVersion{} — non-nil, "[]" on the wire
    for (const v of info.previous) {
      previous.push({ version: v.version, written_at: v.written_at, written_by: v.written_by, lines: v.lines });
    }
    return {
      name: info.name,
      version: info.version,
      previous,
      probation: info.probation,
      written_by: info.written_by,
      updated_at: info.updated_at,
    }; // 200
  } catch (err) {
    const m = (err as Error).message;
    if (errNotFound(err)) {
      return errorBody("not_found", m, { name: request.name }); // 404
    }
    if (m.includes("tool writing is off")) {
      return errorBody("invalid_request", m, null); // 400
    }
    return errorBody("server_error", m, null); // 500
  } finally {
    cl.close();
  }
});

// restoreToolVersion makes a kept version of a tool Nine wrote current again.
patchClass(() => Server, "restoreToolVersion", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.RestoreToolVersionRequestObject,
): Promise<apigen.RestoreToolVersionResponseObject> {
  if (request.name === "") {
    return errorBody("invalid_request", "missing tool name", null); // 400
  }
  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    const msg = await cl.restoreTool(request.name, request.version);
    return { name: request.name, message: msg }; // 200
  } catch (err) {
    const m = (err as Error).message;
    if (errNotFound(err) || m.includes("has no version")) {
      return errorBody("not_found", m, { name: request.name, version: request.version }); // 404
    }
    if (m.includes("tool writing is off")) {
      return errorBody("invalid_request", m, null); // 400
    }
    return errorBody("server_error", m, null); // 500
  } finally {
    cl.close();
  }
});
