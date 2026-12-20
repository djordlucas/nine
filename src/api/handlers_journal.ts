// Ported from internal/api/handlers_journal.go.
//
// Conversation history, trace and replay: three views of one session's event
// journal, read through the daemon (spec/contracts/api.md API-A-1 keeps the
// API process out of the store). History is the daemon's own transcript
// reconstruction; trace and replay are built here from the raw journal, the
// same rows `nine trace` and `nine replay` read.
import * as apigen from "./apigen/api.gen.js";
import * as protocol from "../protocol/index.js";
import { Server } from "./server.js";
import { derefBool, errNotFound, errorBody, page } from "./strict.js";
import { paginate } from "./params.js";
import { patchClass } from "../util/patch.js";

declare module "./server.js" {
  interface Server {
    getConversationHistory(ctx: AbortSignal | undefined, request: apigen.GetConversationHistoryRequestObject): Promise<apigen.GetConversationHistoryResponseObject>;
    getConversationTrace(ctx: AbortSignal | undefined, request: apigen.GetConversationTraceRequestObject): Promise<apigen.GetConversationTraceResponseObject>;
    replayTurn(ctx: AbortSignal | undefined, request: apigen.ReplayTurnRequestObject): Promise<apigen.ReplayTurnResponseObject>;
  }
}

// historyTypes maps the daemon's transcript message types to the entry types
// the API declares. history_user and history_error are the daemon's names for
// a replayed prompt and a turn's error; the API calls them what they are.
export const historyTypes: ReadonlyMap<protocol.MsgType, apigen.HistoryEntryType> = new Map<
  protocol.MsgType,
  apigen.HistoryEntryType
>([
  [protocol.TypeHistoryUser, "user_turn" as apigen.HistoryEntryType],
  [protocol.TypeHistoryError, "turn_error" as apigen.HistoryEntryType],
  [protocol.TypeResponse, "response" as apigen.HistoryEntryType],
  [protocol.TypeToolStart, "tool_start" as apigen.HistoryEntryType],
  [protocol.TypeToolEnd, "tool_end" as apigen.HistoryEntryType],
  [protocol.TypeSubAgentStart, "sub_agent_start" as apigen.HistoryEntryType],
  [protocol.TypeSubAgentEnd, "sub_agent_end" as apigen.HistoryEntryType],
]);

patchClass(() => Server, "getConversationHistory", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetConversationHistoryRequestObject,
): Promise<apigen.GetConversationHistoryResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing conversation id", null); // 400
  }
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
    let msgs: protocol.Msg[];
    try {
      msgs = await cl.sessionHistory(request.id);
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", "conversation not found", { id: request.id }); // 404
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }

    const entries: apigen.HistoryEntry[] = [];
    for (const m of msgs) {
      const [e, ok] = toHistoryEntry(m);
      if (ok) {
        entries.push(e);
      }
    }
    const [data, pagination] = paginate(entries, p);
    return { data, pagination }; // 200
  } finally {
    cl.close();
  }
});

// toHistoryEntry maps one transcript message. A type the API does not declare
// is skipped rather than emitted under a value its enum does not allow.
export function toHistoryEntry(m: protocol.Msg): [apigen.HistoryEntry, boolean] {
  const typ = historyTypes.get(m.type);
  if (typ === undefined) {
    return [{} as apigen.HistoryEntry, false];
  }
  const e: apigen.HistoryEntry = {
    type: typ,
    agent_id: m.agent_id ?? "",
    text: nonEmpty(m.text ?? ""),
    tool_name: nonEmpty(m.tool_name ?? ""),
    tool_output: nonEmpty(m.tool_output ?? ""),
    sub_agent_id: nonEmpty(m.sub_agent_id ?? ""),
    role: nonEmpty(m.role ?? ""),
    status: nonEmpty(m.status ?? ""),
  };
  if (m.tool_input !== undefined) {
    e.tool_input = m.tool_input; // rawJSON: already parsed, re-embeds as journaled
  }
  if ((m.ts ?? 0) > 0) {
    e.timestamp = new Date(m.ts ?? 0);
  }
  if ((m.turn ?? 0) > 0) {
    e.turn_number = m.turn;
  }
  return [e, true];
}

patchClass(() => Server, "getConversationTrace", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.GetConversationTraceRequestObject,
): Promise<apigen.GetConversationTraceResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing conversation id", null); // 400
  }
  let turn = 0;
  if (request.params.turn !== undefined) {
    turn = request.params.turn;
  }
  if (turn < 0) {
    return errorBody("invalid_request", `turn must not be negative, got ${turn}`, null); // 400
  }

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let events: protocol.JournalEvent[];
    try {
      events = await cl.sessionEvents(request.id, turn);
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", "conversation not found", { id: request.id }); // 404
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }

    const out: apigen.TraceResponse = {
      agent_id: request.id,
      turns: countTurns(events),
      events: toTraceEvents(events),
    };
    if (derefBool(request.params.sub_agents)) {
      // Each sub-agent read is its own round trip on its own connection: a
      // client connection carries one request at a time.
      const fetch = async (id: string): Promise<protocol.JournalEvent[]> => {
        const sub = await this.getDaemonClient();
        try {
          return await sub.sessionEvents(id, 0);
        } finally {
          sub.close();
        }
      };
      out.sub_agents = await collectSubAgents(request.id, events, fetch);
    }
    return out; // 200
  } finally {
    cl.close();
  }
});

// zeroTime is how Go's zero time.Time marshals on the wire.
const zeroTime = "0001-01-01T00:00:00Z";

export function toTraceEvents(events: protocol.JournalEvent[]): apigen.TraceEvent[] {
  const out: apigen.TraceEvent[] = [];
  for (const e of events) {
    const te: apigen.TraceEvent = {
      seq: e.seq,
      turn: e.turn,
      type: e.type,
      span_id: nonEmpty(e.span_id),
      parent_span_id: nonEmpty(e.parent_span_id ?? ""),
    };
    if (e.ts !== "" && e.ts !== zeroTime) {
      te.timestamp = new Date(e.ts);
    }
    if (e.payload !== undefined) {
      te.payload = e.payload; // rawJSON: already parsed, re-embeds as journaled
    }
    out.push(te);
  }
  return out;
}

// collectSubAgents reads the trace of every sub-agent spawned in events, and of
// the sub-agents those spawned, as `nine trace --sub-agents` expands them. The
// tree comes back flat, each entry naming its parent and the spawn event, in
// spawn order (depth first). seen stops a sub-agent being read twice. A
// sub-agent whose trace cannot be read says why in place rather than failing
// the whole trace. (Go's walk is synchronous because its fetch blocks; here
// fetch is a promise, so the depth-first walk awaits each fetch in order.)
export async function collectSubAgents(
  rootID: string,
  events: protocol.JournalEvent[],
  fetch: (id: string) => Promise<protocol.JournalEvent[]>,
): Promise<apigen.TraceSubAgent[]> {
  const out: apigen.TraceSubAgent[] = [];
  const seen = new Set<string>([rootID]);
  const walk = async (parent: string, evs: protocol.JournalEvent[]): Promise<void> => {
    for (const e of evs) {
      if (e.type !== "sub_agent_start") {
        continue;
      }
      const p = asPayload<subAgentPayload>(e.payload);
      if (p.sub_id === undefined || p.sub_id === "" || seen.has(p.sub_id)) {
        continue;
      }
      seen.add(p.sub_id);
      const sub: apigen.TraceSubAgent = {
        agent_id: p.sub_id,
        parent_agent_id: parent,
        spawned_at_seq: e.seq,
      };
      let child: protocol.JournalEvent[];
      try {
        child = await fetch(p.sub_id);
      } catch (err) {
        sub.error = (err as Error).message;
        out.push(sub);
        continue;
      }
      sub.events = toTraceEvents(child);
      out.push(sub);
      await walk(p.sub_id, child);
    }
  };
  await walk(rootID, events);
  return out;
}

// countTurns counts the turns the events belong to. Turn 0 is not one: it holds
// events journaled outside any turn, such as the supervisor's.
export function countTurns(events: protocol.JournalEvent[]): number {
  const turns = new Set<number>();
  for (const e of events) {
    if (e.turn > 0) {
      turns.add(e.turn);
    }
  }
  return turns.size;
}

patchClass(() => Server, "replayTurn", async function (this: Server,
  _ctx: AbortSignal | undefined,
  request: apigen.ReplayTurnRequestObject,
): Promise<apigen.ReplayTurnResponseObject> {
  if (request.id === "") {
    return errorBody("invalid_request", "missing conversation id", null); // 400
  }
  if (request.body == null || request.body.turn < 1) {
    return errorBody("invalid_request", "turn is required and must be at least 1", null); // 400
  }
  const turn = request.body.turn;

  let cl: protocol.Client;
  try {
    cl = await this.getDaemonClient();
  } catch (err) {
    return errorBody("service_unavailable", (err as Error).message, null); // 503
  }
  try {
    let events: protocol.JournalEvent[];
    try {
      events = await cl.sessionEvents(request.id, turn);
    } catch (err) {
      if (errNotFound(err)) {
        return errorBody("not_found", "conversation not found", { id: request.id }); // 404
      }
      return errorBody("server_error", (err as Error).message, null); // 500
    }
    if (events.length === 0) {
      return errorBody("not_found", "turn not found", { id: request.id, turn }); // 404
    }
    return buildReplay(request.id, turn, events); // 200
  } finally {
    cl.close();
  }
});

// buildReplay reconstructs one turn from its journal rows. An LLM call's
// request and response share a span, as do a tool call's start and end, so
// each pair is joined on span id; a tool's outbound HTTP is parented to the
// tool call's span.
export function buildReplay(
  agentID: string,
  turn: number,
  events: protocol.JournalEvent[],
): apigen.ReplayTurnResponse {
  const out: apigen.ReplayTurnResponse = {
    agent_id: agentID,
    turn,
    llm_calls: [],
    tool_calls: [],
    sub_agents: [],
  };
  const llmBySpan = new Map<string, number>();
  const toolBySpan = new Map<string, number>();
  const subByID = new Map<string, number>();

  const llmCall = (span: string): apigen.ReplayLLMCall => {
    const existing = llmBySpan.get(span);
    if (existing !== undefined) return out.llm_calls[existing]!;
    const i: number = out.llm_calls.length;
    llmBySpan.set(span, i);
    out.llm_calls.push({ n: 0 });
    return out.llm_calls[i]!;
  };
  const toolCall = (span: string): apigen.ReplayToolCall => {
    const existing = toolBySpan.get(span);
    if (existing !== undefined) return out.tool_calls[existing]!;
    const i: number = out.tool_calls.length;
    toolBySpan.set(span, i);
    out.tool_calls.push({ name: "" });
    return out.tool_calls[i]!;
  };

  for (const e of events) {
    switch (e.type) {
      case "turn_start": {
        const p = asPayload<turnStartPayload>(e.payload);
        out.trigger = nonEmpty(p.trigger ?? "");
        out.input = p.input ?? "";
        break;
      }
      case "llm_request": {
        const p = asPayload<llmRequestPayload>(e.payload);
        const c = llmCall(e.span_id);
        c.n = p.llm_call_n ?? 0;
        c.system = nonEmpty(p.system ?? "");
        c.message_count = p.messages?.length ?? 0;
        c.tool_names = nonNil(p.tool_names);
        c.tokens_used = p.tokens_used ?? 0;
        c.budget = p.budget ?? 0;
        break;
      }
      case "llm_response": {
        const p = asPayload<llmResponsePayload>(e.payload);
        const c = llmCall(e.span_id);
        c.n = p.llm_call_n ?? 0;
        c.stop_reason = nonEmpty(p.stop_reason ?? "");
        c.text = nonEmpty(p.text ?? "");
        if ((p.input_tokens ?? 0) > 0 || (p.output_tokens ?? 0) > 0) {
          c.input_tokens = p.input_tokens ?? 0;
          c.output_tokens = p.output_tokens ?? 0;
        }
        const calls: apigen.ReplayRequestedTool[] = [];
        for (const tc of p.tool_calls ?? []) {
          const rt: apigen.ReplayRequestedTool = { name: tc.Name ?? "" };
          if (tc.Input !== undefined) {
            rt.input = tc.Input; // rawJSON passthrough
          }
          calls.push(rt);
        }
        c.tool_calls = calls;
        break;
      }
      case "tool_start": {
        const p = asPayload<toolStartPayload>(e.payload);
        const t = toolCall(e.span_id);
        t.name = p.name ?? "";
        if (p.input !== undefined) {
          t.input = p.input;
        }
        break;
      }
      case "tool_end": {
        const p = asPayload<toolEndPayload>(e.payload);
        const t = toolCall(e.span_id);
        t.name = p.name ?? "";
        if (t.input === undefined && p.input !== undefined) {
          t.input = p.input;
        }
        t.output = p.output ?? "";
        t.error = nonEmpty(p.error ?? "");
        t.duration_ms = p.duration_ms ?? 0;
        t.attempts = p.attempts ?? 0;
        if (p.truncated === true) {
          t.truncated = true;
        }
        if ((p.output_chars ?? 0) > 0) {
          t.output_chars = p.output_chars;
        }
        t.spill_path = nonEmpty(p.spill_path ?? "");
        break;
      }
      case "tool_http": {
        const p = asPayload<toolHTTPPayload>(e.payload);
        const t = toolCall(e.parent_span_id ?? "");
        if (t.name === "") {
          t.name = p.tool ?? "";
        }
        const req: apigen.ReplayHTTPRequest = {
          method: nonEmpty(p.method ?? ""),
          url: nonEmpty(p.url ?? ""),
          host: nonEmpty(p.host ?? ""),
          bytes: p.bytes ?? 0,
          duration_ms: p.duration_ms ?? 0,
          error: nonEmpty(p.error ?? ""),
        };
        if ((p.status ?? 0) !== 0) {
          req.status = p.status;
        }
        if (p.truncated === true) {
          req.truncated = true;
        }
        (t.http ??= []).push(req);
        break;
      }
      case "sub_agent_start":
      case "sub_agent_end": {
        const p = asPayload<subAgentPayload>(e.payload);
        if (p.sub_id === undefined || p.sub_id === "") {
          continue;
        }
        const existing = subByID.get(p.sub_id);
        let i: number;
        if (existing !== undefined) {
          i = existing;
        } else {
          i = out.sub_agents.length;
          subByID.set(p.sub_id, i);
          out.sub_agents.push({ id: p.sub_id });
        }
        const sa = out.sub_agents[i]!;
        if (p.task !== undefined && p.task !== "") {
          sa.task = p.task;
        }
        if (p.role !== undefined && p.role !== "") {
          sa.role = p.role;
        }
        if (e.type === "sub_agent_end") {
          sa.status = nonEmpty(p.status ?? "");
        }
        break;
      }
      case "turn_end": {
        const p = asPayload<turnEndPayload>(e.payload);
        out.result = {
          text: p.result ?? "",
          error: nonEmpty(p.error ?? ""),
          tool_count: p.tool_count ?? 0,
          duration_ms: p.duration_ms ?? 0,
        };
        break;
      }
    }
  }
  return out;
}

// asPayload reads a journal event's payload as a struct. Go ignores the
// json.Unmarshal error, leaving a zero struct; a non-object payload does the
// same here.
function asPayload<T extends object>(payload: unknown): T {
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    return payload as T;
  }
  return {} as T;
}

// --- journal payloads ---
//
// These mirror the bodies the daemon journals (internal/runtime/journal.go);
// spec/contracts/event-journal.md is their contract. llm.Message and
// llm.ToolCall carry no json tags, so their fields arrive under Go names.

interface turnStartPayload {
  input?: string; // json:"input"
  trigger?: string; // json:"trigger"
}

interface turnEndPayload {
  result?: string; // json:"result"
  error?: string; // json:"error"
  tool_count?: number; // json:"tool_count"
  duration_ms?: number; // json:"duration_ms"
}

interface llmRequestPayload {
  system?: string; // json:"system"
  messages?: unknown[]; // json:"messages"
  tool_names?: string[]; // json:"tool_names"
  tokens_used?: number; // json:"tokens_used"
  budget?: number; // json:"budget"
  llm_call_n?: number; // json:"llm_call_n"
}

interface llmResponsePayload {
  text?: string; // json:"text"
  tool_calls?: Array<{
    Name?: string; // json:"Name" (llm.ToolCall has no json tags)
    Input?: unknown; // json:"Input"
  }>; // json:"tool_calls"
  stop_reason?: string; // json:"stop_reason"
  llm_call_n?: number; // json:"llm_call_n"
  input_tokens?: number; // json:"input_tokens"
  output_tokens?: number; // json:"output_tokens"
}

interface toolStartPayload {
  name?: string; // json:"name"
  input?: unknown; // json:"input"
}

interface toolEndPayload {
  name?: string; // json:"name"
  input?: unknown; // json:"input"
  output?: string; // json:"output"
  truncated?: boolean; // json:"truncated"
  spill_path?: string; // json:"spill_path"
  output_chars?: number; // json:"output_chars"
  duration_ms?: number; // json:"duration_ms"
  attempts?: number; // json:"attempts"
  error?: string; // json:"error"
}

interface toolHTTPPayload {
  tool?: string; // json:"tool"
  method?: string; // json:"method"
  host?: string; // json:"host"
  url?: string; // json:"url"
  status?: number; // json:"status"
  bytes?: number; // json:"bytes"
  truncated?: boolean; // json:"truncated"
  duration_ms?: number; // json:"duration_ms"
  error?: string; // json:"error"
}

interface subAgentPayload {
  sub_id?: string; // json:"sub_id"
  task?: string; // json:"task"
  status?: string; // json:"status"
  role?: string; // json:"role"
}

// rawJSON passes a JSON value through unchanged: the payload was parsed at the
// protocol boundary, so JSON.stringify re-embeds it as journaled rather than
// re-encoded (Go: json.RawMessage in an interface{} field marshals as the
// bytes it holds).
export function rawJSON(b: unknown): unknown {
  return b;
}

// nonEmpty returns undefined for "", so an absent value is omitted rather than
// sent as an empty string.
export function nonEmpty(s: string): string | undefined {
  if (s === "") {
    return undefined;
  }
  return s;
}

export function nonNil<T>(s: T[] | undefined): T[] {
  if (s === undefined) {
    return [];
  }
  return s;
}
