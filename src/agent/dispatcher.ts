// Port of internal/agent/dispatcher.go.
//
// Package agent contains the tool dispatcher and the agent loop.
//
// Import-graph note: the Dispatcher methods that Go declares in workspace.go,
// spill.go and refs.go (SetWorkspace, SetSpill, SetMaxOutputTokens,
// SetRefResolver, capOrSpill, expandRefs) are declared on the class here so
// that workspace.ts/spill.ts/refs.ts can stay leaf modules — the register_*
// files must not import dispatcher.ts at runtime (dispatcher.ts imports
// intercepted.ts, which imports every register_* file, so a runtime edge back
// would be a cycle).

import { Buffer } from "node:buffer";

import type * as llm from "../llm/index.js";
import type { Manager, Plugin } from "../plugin/manager.js";
import type { ToolDefinition } from "../plugin/contract.js";
import { InterceptedDefs } from "./intercepted.js";
import { MaxRefBytes, refParams, type RefResolver } from "./refs.js";
import { clipHead, logSpill, logSpillFailure, runeCount, spilledPreviewChars, spillPreview, type SpillFn } from "./spill.js";
import { decodeArgs, registerWorkspacePlaceholders, type WorkspaceBackend } from "./workspace.js";

/**
 * DefaultMaxOutputTokens is the per-result token cap. Results exceeding it are
 * spilled to the file store and replaced with a preview, or — with no spill
 * sink registered — truncated, before being appended to the scratchpad.
 */
export const DefaultMaxOutputTokens = 2048;

/** Hook is called after a tool call succeeds. */
export type Hook = (toolName: string, args: unknown, output: string) => void;

/** CallResult is the output of a dispatched tool call. Internal struct, so fields are camelCase. */
export interface CallResult {
  output: string;
  truncated: boolean; // true when the output exceeded the cap
  // spillPath is the file-store path holding the full output, set only when
  // an over-cap result was spilled rather than merely truncated.
  spillPath: string;
  // outputChars is the length of the tool's original output, set only when it
  // exceeded the cap. Output alone cannot report it — it is the preview.
  // Characters, not bytes: it is the unit read_file's offset/limit address,
  // so the model can do arithmetic between the two.
  outputChars: number;
  // backend labels which backend ran the tool ("builtin", "plugin", "tool").
  backend: string;
}

function zeroCallResult(): CallResult {
  return { output: "", truncated: false, spillPath: "", outputChars: 0, backend: "" };
}

/**
 * ApprovalFn is consulted before a gated tool runs. Returning a non-nil error
 * blocks the call; the error is surfaced to the model as a normal tool failure.
 */
export type ApprovalFn = (
  signal: AbortSignal | undefined,
  toolName: string,
  args: unknown,
) => Promise<Error | null> | Error | null;

/**
 * ApprovalError wraps a gated call a human declined, or one whose approval
 * could not be obtained (the question timed out or the turn was cancelled).
 *
 * It exists so the retry loop can tell a *decision* from a transient failure:
 * re-dispatching a rejected call just asks the same person the same question
 * again, and with parallel sub-agent gates (R-HITL.5) that multiplies into a
 * barrage. dispatchWithRetry treats it as terminal. The wrapped error carries
 * the message the model sees, unchanged.
 */
export class ApprovalError extends Error {
  readonly err: Error;
  constructor(err: Error) {
    super(err.message);
    this.name = "ApprovalError";
    this.err = err;
    this.cause = err;
  }
  unwrap(): Error {
    return this.err;
  }
}

/**
 * JobStarter records a long-running plugin job a tool call returned instead of a
 * result (docs/plugin-capabilities.md §5) and returns the observation the model
 * sees — a short line naming the job's stable handle. It is set per conversation
 * (the owner) so a completion can be notified back; without one, a plugin that
 * returns a job id is an error.
 */
export interface JobStarter {
  startJob(
    signal: AbortSignal | undefined,
    pluginName: string,
    tool: string,
    pluginJobID: string,
    ack: string,
  ): Promise<string> | string;
}

/** HandlerFn is one registered tool handler: raw JSON arguments in (parsed value), one string out. */
export type HandlerFn = (signal: AbortSignal | undefined, args: unknown) => string | Promise<string>;

/**
 * Dispatcher routes tool calls to registered plugins or to core-intercepted
 * handlers, expands ref arguments, applies post-call hooks, and enforces the
 * output token cap.
 */
export class Dispatcher {
  handlers: Record<string, HandlerFn> = {};
  backends: Record<string, string> = {};
  // workspace is the index over the operator's directory, when one is
  // configured. file_search_text consults it in addition to the store, so one
  // search covers both what a tool stored and what is on disk.
  workspace: WorkspaceBackend | null = null;
  hooks: Record<string, Hook[]> = {};
  gated: Record<string, boolean> = {};
  approve: ApprovalFn | null = null;

  // Large-output plumbing (adr/tool-output-spill.md): spill writes over-cap
  // results out to the file store, resolveRef reads them back into the
  // arguments of tools that declare a ref parameter, and refParams indexes
  // which arguments those are.
  spill: SpillFn | null = null;
  resolveRef: RefResolver | null = null;
  refParams: Record<string, string[]> = {};
  maxOutputTokens: number = DefaultMaxOutputTokens;

  // jobs records long-running plugin jobs (docs/plugin-capabilities.md §5), set
  // per worker via SetJobStarter. Null when jobs are not enabled.
  jobs: JobStarter | null = null;

  /**
   * SetApproval registers fn as an approval gate for the named tools. Before any
   * gated tool is dispatched, fn is called; a non-nil error blocks the call.
   * Intended for interactive sessions only (see internal/runtime/hitl.go).
   */
  setApproval(toolNames: string[], fn: ApprovalFn | null): void {
    if (toolNames.length === 0 || fn === null) {
      return;
    }
    this.gated = {};
    for (const n of toolNames) {
      this.gated[n] = true;
    }
    this.approve = fn;
  }

  /** SetJobStarter installs the sink for plugin jobs. Registered per worker so the job is keyed to the conversation that started it. */
  setJobStarter(js: JobStarter | null): void {
    this.jobs = js;
  }

  /** RegisterPlugin indexes all tools advertised by p so they can be dispatched. */
  registerPlugin(m: Manager, p: Plugin): void {
    for (const t of p.tools) {
      this.registerPluginTool(m, p, t);
    }
  }

  private registerPluginTool(m: Manager, p: Plugin, t: ToolDefinition): void {
    const toolName = t.name;
    this.declareRefParams(toolName, t.input_schema);
    this.backends[toolName] = "plugin";
    this.handlers[toolName] = async (signal, args) => {
      const cr = await m.call(signal, p, toolName, args);
      if (cr.job_id) {
        throw new Error(`plugin ${JSON.stringify(p.name)} returned a job id but jobs are suspended (adr/modular_nine.md P4)`);
      }
      return cr.output;
    };
  }

  /**
   * RefreshPlugins replaces every plugin-backed handler with those of the
   * manager's currently running plugins. It is the dispatch half of per-turn
   * live grants (adr/agents-concept.md A7, Q32): called between turns, never
   * mid-turn, so a call always sees one whole generation of handlers — old or
   * new, never a gap. allow, when non-null, is the role's plugin-tool filter, so
   * a newly installed tool outside the role's set is never callable even though
   * it is not advertised (R-ROLE.4 boundary 2 holds across a refresh).
   */
  async refreshPlugins(m: Manager, allow: ((name: string) => boolean) | null): Promise<void> {
    for (const [name, backend] of Object.entries(this.backends)) {
      if (backend === "plugin") {
        delete this.handlers[name];
        delete this.backends[name];
      }
    }
    for (const p of await m.running()) {
      if (p === null || p === undefined) {
        continue;
      }
      for (const t of p.tools) {
        if (allow !== null && !allow(t.name)) {
          continue;
        }
        this.registerPluginTool(m, p, t);
      }
    }
  }

  /**
   * InjectHandler registers a handler function directly by tool name.
   * Intended for testing; overwrites any existing handler.
   */
  injectHandler(toolName: string, fn: HandlerFn): void {
    this.handlers[toolName] = fn;
    this.backends[toolName] = "builtin";
  }

  /**
   * InjectHandlerWithSchema is InjectHandler for a tool whose input schema
   * matters — in practice, one declaring an x-nine-ref parameter (refs.go).
   * Intended for testing; production tools get their schemas from RegisterPlugin
   * (plugins) or InterceptedDefs (core).
   */
  injectHandlerWithSchema(toolName: string, schema: unknown, fn: HandlerFn): void {
    this.declareRefParams(toolName, schema);
    this.handlers[toolName] = fn;
    this.backends[toolName] = "builtin";
  }

  /**
   * RestrictTo removes every registered handler whose name is not in names.
   * It enforces a role's tool allowlist at the dispatch boundary (docs/roles.md
   * R-ROLE.4): a tool outside the role's set cannot be called even if the model
   * hallucinates it — Dispatch returns "unknown tool". Call after all Register*
   * functions; names absent from the registered set are ignored (R-ROLE.5).
   */
  restrictTo(names: string[]): void {
    const allowed: Record<string, boolean> = {};
    for (const n of names) {
      allowed[n] = true;
    }
    for (const name of Object.keys(this.handlers)) {
      if (!allowed[name]) {
        delete this.handlers[name];
      }
    }
  }

  /**
   * Has reports whether toolName has a registered handler — i.e. whether
   * Dispatch would route it rather than fail with "unknown tool". Callers that
   * hold more than one dispatch surface (the daemon holds this one plus the
   * plugin manager) use it to pick the right one before dispatching.
   */
  has(toolName: string): boolean {
    return this.handlers[toolName] !== undefined;
  }

  /** AddHook registers h to be called after every successful call to toolName. */
  addHook(toolName: string, h: Hook): void {
    (this.hooks[toolName] ??= []).push(h);
  }

  /**
   * Dispatch routes the call, expands ref arguments, runs post-call hooks, and
   * caps the output.
   *
   * The approval gate and the post-call hooks both see the model's original
   * arguments, not the ref-expanded ones — a human approving a call should read
   * the handle the model chose, not the payload behind it.
   */
  async dispatch(signal: AbortSignal | undefined, toolName: string, args: unknown): Promise<CallResult> {
    const fn = this.handlers[toolName];
    if (fn === undefined) {
      throw new Error(`unknown tool: ${toolName}${this.didYouMean(toolName)}`);
    }

    // Normalize nil/empty args to {} so every handler can json.Unmarshal
    // unconditionally. The LLM providers sanitize invalid tool-call input to
    // nil to keep the journal marshal-safe; without this, a handler that
    // receives nil gets "unexpected end of JSON input" instead of a clean
    // zero-value struct it can validate.
    if (args === undefined || args === null) {
      args = {};
    }

    if (this.approve !== null && this.gated[toolName] === true) {
      const err = await this.approve(signal, toolName, args);
      if (err !== null) {
        throw err;
      }
    }

    const callArgs = await this.expandRefs(signal, toolName, args);

    const output = await fn(signal, callArgs);

    for (const h of this.hooks[toolName] ?? []) {
      h(toolName, args, output);
    }

    return await this.capOrSpill(signal, toolName, output);
  }

  /**
   * DispatchPreview routes a call straight to the handler, skipping the approval
   * gate, the ref expansion, and the hooks. The approval gate itself uses it to
   * run a tool's own preview while asking the human — re-entering Dispatch would
   * gate the preview too, and ref expansion would replace the handle the human is
   * shown with the payload behind it.
   */
  async dispatchPreview(signal: AbortSignal | undefined, toolName: string, args: unknown): Promise<CallResult> {
    const fn = this.handlers[toolName];
    if (fn === undefined) {
      throw new Error(`unknown tool: ${toolName}`);
    }
    if (args === undefined || args === null) {
      args = {};
    }
    const output = await fn(signal, args);
    // No cap: a preview exists to be read in full by the approval prompt, and
    // capping it would spill it to a handle the human cannot read.
    return { output, truncated: false, spillPath: "", outputChars: 0, backend: "" };
  }

  /**
   * Backend returns the backend label for toolName. Tools registered directly
   * via d.handlers (core builtins) default to "builtin" when not explicitly
   * labeled by RegisterPlugin/RegisterSandboxed/InjectHandler.
   */
  backend(toolName: string): string {
    return this.backends[toolName] ?? "builtin";
  }

  /**
   * SetWorkspace installs the workspace index and registers list_files.
   *
   * Registering the tool here rather than in RegisterMemoryTools keeps the two
   * independent: a daemon with no workspace configured advertises no list_files,
   * instead of advertising one that can only answer "nothing".
   */
  setWorkspace(ws: WorkspaceBackend | null): void {
    this.workspace = ws;
    if (ws === null) {
      // Advertised but unconfigured: the tool explains the setting rather than
      // failing as an unknown tool, which reads like a Nine bug.
      registerWorkspacePlaceholders(this);
      return;
    }
    this.handlers["list_files"] = async (signal, args) => {
      const req = decodeArgs<{ prefix?: string; pattern?: string; changed_since?: string; limit?: number }>(args);
      if (req === null) {
        throw new Error("list_files: json: cannot unmarshal value into Go value of type struct");
      }
      return await ws.list(signal, req.prefix ?? "", req.pattern ?? "", req.changed_since ?? "", req.limit ?? 0);
    };
    this.backends["list_files"] = "builtin";
  }

  /** SetSpill registers fn as the overflow sink for over-cap tool output. With no sink registered the dispatcher truncates as it always has. */
  setSpill(fn: SpillFn | null): void {
    this.spill = fn;
  }

  /**
   * SetMaxOutputTokens overrides the per-result output cap. Values <= 0 are
   * ignored, keeping DefaultMaxOutputTokens.
   */
  setMaxOutputTokens(n: number): void {
    if (n > 0) {
      this.maxOutputTokens = n;
    }
  }

  /** SetRefResolver registers fn as the reader for x-nine-ref arguments. With no resolver registered, ref arguments are passed through untouched. */
  setRefResolver(fn: RefResolver | null): void {
    this.resolveRef = fn;
  }

  /**
   * maxOutputChars is the cap in characters, using the 4-chars-per-token estimate
   * the context builder uses (internal/context/builder.go).
   */
  maxOutputChars(): number {
    return this.maxOutputTokens * 4;
  }

  /**
   * capOrSpill enforces the output cap. Output within the cap passes through
   * untouched. Over-cap output is written to the spill sink (when one is
   * registered) and replaced with a head+tail preview naming the path; without a
   * sink, or if the sink fails, it falls back to a head-only truncation.
   */
  async capOrSpill(signal: AbortSignal | undefined, toolName: string, output: string): Promise<CallResult> {
    const maxChars = this.maxOutputChars();
    // Go compares len(output) — bytes — against the char-named cap.
    if (Buffer.byteLength(output, "utf8") <= maxChars) {
      return { output, truncated: false, spillPath: "", outputChars: 0, backend: "" };
    }

    const res: CallResult = { output: "", truncated: true, spillPath: "", outputChars: runeCount(output), backend: "" };
    if (this.spill === null) {
      res.output = clipHead(output, maxChars) + "\n[output truncated]";
      return res;
    }

    let path: string;
    try {
      path = await this.spill(signal, toolName, output);
    } catch (err) {
      // Graceful degradation: the model still gets the truncated output it
      // would have got before spilling existed.
      logSpillFailure(toolName, Buffer.byteLength(output, "utf8"), err);
      res.output = clipHead(output, maxChars) + "\n[output truncated]";
      return res;
    }

    res.spillPath = path;
    // Preview budget is the smaller spilled size, not the cap — the rest is
    // retrievable now, so context spent on it is wasted (see
    // spilledPreviewChars). Never exceed the cap for a tiny over-cap result.
    const previewChars = Math.min(spilledPreviewChars, maxChars);
    res.output = spillPreview(output, previewChars, path);
    logSpill(toolName, Buffer.byteLength(output, "utf8"), path);
    return res;
  }

  /**
   * declareRefParams indexes the ref-marked properties of defs so Dispatch knows
   * which arguments to expand. Called for core tool definitions at New and for
   * each plugin's advertised tools at RegisterPlugin.
   */
  declareRefParams(name: string, schema: unknown): void {
    const params = refParams(schema);
    if (params.length > 0) {
      this.refParams[name] = params;
    }
  }

  declareToolDefRefParams(defs: llm.ToolDef[]): void {
    for (const def of defs) {
      this.declareRefParams(def.name, def.input_schema);
    }
  }

  /**
   * expandRefs replaces each ref-marked argument's path with the content stored
   * at that path. Arguments the tool did not mark are untouched, as is an absent
   * or empty ref argument — marking a property makes it ref-capable, not
   * mandatory.
   *
   * Expansion happens after the approval gate and does not affect what the
   * journal or post-call hooks record, both of which see the model's original
   * arguments. That is intentional: the trace should show the handle the model
   * actually chose, not a megabyte the daemon substituted.
   */
  private async expandRefs(signal: AbortSignal | undefined, toolName: string, args: unknown): Promise<unknown> {
    const names = this.refParams[toolName];
    if (names === undefined || names.length === 0 || this.resolveRef === null) {
      return args;
    }

    let obj: Record<string, unknown>;
    let wasRaw = false; // Go's json.RawMessage form: a JSON text, not a live value
    if (typeof args === "string") {
      try {
        const parsed: unknown = JSON.parse(args);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return args; // not a JSON object; nothing to expand
        }
        obj = parsed as Record<string, unknown>;
        wasRaw = true;
      } catch {
        return args; // not a JSON object; nothing to expand
      }
    } else if (typeof args !== "object" || args === null || Array.isArray(args)) {
      return args; // not a JSON object; nothing to expand
    } else {
      obj = args as Record<string, unknown>;
    }

    let expanded = false;
    for (const name of names) {
      const raw = obj[name];
      // Go: json.Unmarshal(raw, &path) — only a JSON string decodes, and an
      // empty path is skipped either way.
      if (typeof raw !== "string" || raw === "") {
        continue;
      }
      const path = raw;
      let content: string;
      try {
        content = await this.resolveRef(signal, path);
      } catch (err) {
        throw new Error(`${toolName}: resolving ${name} reference ${JSON.stringify(path)}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
      const bytes = Buffer.byteLength(content, "utf8"); // Go len(content) is bytes
      if (bytes > MaxRefBytes) {
        throw new Error(
          `${toolName}: ${name} reference ${JSON.stringify(path)} is ${bytes} bytes, over the ${MaxRefBytes}-byte limit; read it in slices with read_file(path, offset, limit) instead`,
        );
      }
      // Go stores json.Marshal(content) — the JSON string value — back into the
      // object; the parsed equivalent is the string itself.
      obj[name] = content;
      expanded = true;
    }
    if (!expanded) {
      return args;
    }
    // A raw JSON text goes back as raw JSON text, the way Go re-marshals the
    // RawMessage.
    return wasRaw ? JSON.stringify(obj) : obj;
  }

  /**
   * didYouMean names the registered tools closest to a name the model invented,
   * as a suffix for the unknown-tool error. A model that reaches for a plausible
   * wrapper — `tool_call` for a tool it just wrote — is one hop from the right
   * call, and a bare "unknown tool" gives it nothing to correct with. Empty when
   * nothing is close enough to suggest.
   */
  private didYouMean(name: string): string {
    const near: string[] = [];
    for (const candidate of Object.keys(this.handlers)) {
      if (candidate.includes(name) || name.includes(candidate) || editDistance(name, candidate) <= 2) {
        near.push(candidate);
      }
    }
    let hint = ". Call a tool by its exact name";
    if (this.handlers["tool_list"] !== undefined) {
      hint += "; tool_list shows the tools you have";
    }
    if (near.length === 0) {
      return hint;
    }
    near.sort();
    const shown = near.length > 3 ? near.slice(0, 3) : near;
    return `. Did you mean ${shown.join(", ")}?${hint}`;
  }
}

/** New returns an empty Dispatcher. Register handlers with the Register* functions before dispatching. */
export function newDispatcher(): Dispatcher {
  const d = new Dispatcher();
  // Core-intercepted tools declare their ref parameters in the same static
  // definitions the model is shown, so index them up front.
  d.declareToolDefRefParams(InterceptedDefs);
  return d;
}

/** editDistance is Levenshtein distance, used only to rank near-miss tool names. */
export function editDistance(a: string, b: string): number {
  let prev: number[] = [];
  let cur: number[] = [];
  for (let j = 0; j <= b.length; j++) {
    prev[j] = j;
  }
  for (let i = 1; i <= a.length; i++) {
    cur = new Array(b.length + 1);
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(cur[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length]!;
}

// zeroCallResult is used by dispatchWithRetry's zero-value CallResult.
export { zeroCallResult };
