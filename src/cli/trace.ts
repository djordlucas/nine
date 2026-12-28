// Ported from internal/cli/trace.go — `nine trace` / `nine replay`: the session
// event journal rendered as a timeline, or one turn reconstructed in detail.
//
// The CLI methods hang on the class from commands.ts by prototype assignment
// (the memory/db.ts Store pattern); commands.ts's merged CLI interface already
// declares trace/replay, so no declare-module block is needed here.
import { type Config, databasePath } from "../config/index.js";
import { errorMessage, type Store } from "../memory/db.js";
import { closeStores, openJournalStores, readJournalEvents } from "./journal_files.js";
import "../memory/events.js"; // installs Store.prototype.sessionEventsByAgent
import type { SessionEvent } from "../memory/events.js";
import { CLI } from "./commands.js";
import { fprintf, sprintf, type Writer } from "./output.js";
import { patchClass } from "../util/patch.js";

// Trace prints the session event journal for agentID as a compact one-line-per-
// event timeline (adr/event-log.md §10). With turn > 0 only that turn is shown.
// It reads session_events directly from the store, so it works after a restart
// and with the daemon down — the post-hoc debugging case. The store is opened
// read-only: this runs in a second process that may well be sharing the file
// with a running daemon, and a read-only connection takes a WAL snapshot
// without ever blocking, or being blocked by, the daemon's writer.
//
// When subAgents is true, each sub_agent_start event expands into the spawned
// sub-agent's own journal, nested inline and indented beneath the marker, and
// recursively for sub-agents of sub-agents.
patchClass(() => CLI, "trace", async function (this: CLI,
  cfg: Config,
  agentID: string,
  turn: number,
  subAgents: boolean,
): Promise<Error | null> {
  const dbPath = await databasePath(cfg);
  let stores: Store[];
  try {
    stores = await openJournalStores(dbPath);
  } catch (err) {
    return new Error(`open memory store: ${errorMessage(err)}`, { cause: err });
  }
  try {
    let events: SessionEvent[] | null;
    try {
      events = readJournalEvents(stores, agentID);
    } catch (err) {
      return new Error(`read session events: ${errorMessage(err)}`, { cause: err });
    }
    if (subAgents) {
      formatTraceTree(this.out, agentID, events, turn, (id) => readJournalEvents(stores, id));
    } else {
      formatTrace(this.out, agentID, events, turn);
    }
    return null;
  } finally {
    closeStores(stores);
  }
});

// Replay reconstructs a single turn of agentID from the journal: each inner LLM
// request → response → tool call I/O, with token usage and timings
// (adr/event-log.md §10). turn must be > 0.
patchClass(() => CLI, "replay", async function (this: CLI,
  cfg: Config,
  agentID: string,
  turn: number,
): Promise<Error | null> {
  if (turn <= 0) {
    return new Error("usage: nine replay <agent-id> --turn <N>");
  }
  const events = await readEvents(cfg, agentID);
  if (events instanceof Error) return events;
  formatReplay(this.out, agentID, events, turn);
  return null;
});

// readEvents opens the registry and every per-agent database read-only (see
// Trace) and returns agentID's journal, merged on the shared seq order.
async function readEvents(cfg: Config, agentID: string): Promise<SessionEvent[] | null | Error> {
  const dbPath = await databasePath(cfg);
  let stores: Store[];
  try {
    stores = await openJournalStores(dbPath);
  } catch (err) {
    return new Error(`open memory store: ${errorMessage(err)}`, { cause: err });
  }
  try {
    try {
      return readJournalEvents(stores, agentID);
    } catch (err) {
      return new Error(`read session events: ${errorMessage(err)}`, { cause: err });
    }
  } finally {
    closeStores(stores);
  }
}

// --- payload parse structs (mirror the JSON written in internal/runtime/journal.go) ---
//
// llm.Message / llm.ToolCall have no json tags, so their fields serialize under
// their Go names (Role, Text, Name, Input) — matched here. Fields are optional
// because unpack ignores shape errors and a sparse payload leaves them unset
// (Go zero values); readers substitute the zero value with ??.

export interface turnStartPayload {
  input?: string;
  trigger?: string;
}

export interface turnEndPayload {
  result?: string;
  error?: string;
  tool_count?: number;
  duration_ms?: number;
}

export interface traceMessage {
  Role?: string;
  Text?: string;
}

export interface traceToolCall {
  Name?: string;
  Input?: unknown; // Go json.RawMessage → unknown (parsed JSON value)
}

export interface llmRequestPayload {
  system?: string;
  messages?: traceMessage[] | null;
  tool_names?: string[] | null;
  tokens_used?: number;
  budget?: number;
  llm_call_n?: number;
}

export interface llmResponsePayload {
  text?: string;
  tool_calls?: traceToolCall[] | null;
  stop_reason?: string;
  llm_call_n?: number;
}

export interface toolEndPayload {
  name?: string;
  output?: string;
  truncated?: boolean;
  spill_path?: string;
  output_chars?: number;
  duration_ms?: number;
  attempts?: number;
  error?: string;
}

// toolHTTPPayload mirrors runtime.toolHTTPPayload — one outbound request a
// tool call made, nested under the tool call that made it.
export interface toolHTTPPayload {
  tool?: string;
  method?: string;
  host?: string;
  url?: string;
  status?: number;
  bytes?: number;
  truncated?: boolean;
  duration_ms?: number;
  error?: string;
}

export interface toolStartPayload {
  name?: string;
  input?: unknown; // Go json.RawMessage → unknown
}

export interface contextPayload {
  used?: number;
  budget?: number;
}

export interface subAgentPayload {
  sub_id?: string;
  task?: string;
  status?: string;
}

// unpack mirrors e.Payload into v, ignoring errors (a malformed payload just
// yields a sparse summary rather than aborting the whole trace). The store
// hands back the parsed JSON value (Go json.RawMessage holds raw bytes and
// json.Unmarshal re-parses them); a non-object payload counts as the unmarshal
// error Go would hit.
export function unpack(e: SessionEvent, v: object): void {
  if (typeof e.payload === "object" && e.payload !== null && !Array.isArray(e.payload)) {
    Object.assign(v, e.payload);
  }
}

// rawText renders a RawMessage field the way Go's string(p.Input) does: the raw
// JSON text. A nil RawMessage is "" in Go; here undefined/null map to "".
export function rawText(v: unknown): string {
  if (v === undefined || v === null) return "";
  return typeof v === "string" ? v : JSON.stringify(v);
}

// trunc flattens newlines and cuts s to at most n BYTES, appending "…".
// Unlike clip, Go's len(s)/s[:n] here are byte-based (a cut can land mid-rune,
// exactly as in Go) — so this slices the UTF-8 buffer, not runes.
export function trunc(s: string, n: number): string {
  s = s.replaceAll("\n", " ");
  const b = Buffer.from(s, "utf8");
  if (b.length <= n) return s;
  if (n <= 1) return b.subarray(0, n).toString("utf8");
  return b.subarray(0, n - 1).toString("utf8") + "…";
}

export function formatTrace(w: Writer, agentID: string, events: SessionEvent[] | null, turnFilter: number): void {
  if (turnFilter > 0) {
    events = filterTurn(events, turnFilter);
  }
  if (!events || events.length === 0) {
    if (turnFilter > 0) {
      fprintf(w, "no events for turn %d of %s\n", turnFilter, agentID);
    } else {
      fprintf(w, "no events recorded for %s\n", agentID);
    }
    return;
  }

  const turns = new Set<number>();
  for (const e of events) {
    turns.add(e.turn ?? 0);
  }
  fprintf(w, "session %s — %d events across %d turn(s)\n\n", agentID, events.length, turns.size);

  let lastTurn = -1;
  for (const e of events) {
    const turn = e.turn ?? 0;
    if (turn !== lastTurn) {
      if (lastTurn !== -1) {
        fprintf(w, "\n");
      }
      lastTurn = turn;
    }
    fprintf(w, "#%-5d t%-2d  %-16s %s\n", e.seq ?? 0, turn, e.type, traceSummary(e));
  }
}

// subAgentFetch reads a sub-agent's journal by ID, matching
// memory.Store.sessionEventsByAgent. The TS store method throws on a DB error
// (Go returns it), so callers wrap the call.
export type SubAgentFetch = (agentID: string) => SessionEvent[] | null;

// formatTraceTree renders agentID's trace like formatTrace, but expands each
// sub_agent_start event into the spawned sub-agent's own journal, nested and
// indented beneath the marker, recursively. The turn filter applies only to the
// top-level (parent) trace; an expanded sub-agent is always shown in full.
export function formatTraceTree(
  w: Writer,
  agentID: string,
  events: SessionEvent[] | null,
  turnFilter: number,
  fetch: SubAgentFetch,
): void {
  if (turnFilter > 0) {
    events = filterTurn(events, turnFilter);
  }
  if (!events || events.length === 0) {
    if (turnFilter > 0) {
      fprintf(w, "no events for turn %d of %s\n", turnFilter, agentID);
    } else {
      fprintf(w, "no events recorded for %s\n", agentID);
    }
    return;
  }
  renderTraceNode(w, agentID, events, "", true, fetch, new Set([agentID]));
}

// renderTraceNode prints one agent's events with the given indent, recursing
// into sub-agents on each sub_agent_start. seen guards against re-expanding an
// ID (cycles or a sub-agent referenced twice).
function renderTraceNode(
  w: Writer,
  agentID: string,
  events: SessionEvent[],
  indent: string,
  root: boolean,
  fetch: SubAgentFetch,
  seen: Set<string>,
): void {
  const turns = new Set<number>();
  for (const e of events) {
    turns.add(e.turn ?? 0);
  }
  if (root) {
    fprintf(w, "session %s — %d events across %d turn(s)\n\n", agentID, events.length, turns.size);
  } else {
    fprintf(w, "%s└─ sub-agent %s — %d events across %d turn(s)\n", indent, agentID, events.length, turns.size);
  }

  let lastTurn = -1;
  for (const e of events) {
    const turn = e.turn ?? 0;
    if (turn !== lastTurn) {
      if (lastTurn !== -1) {
        fprintf(w, "%s\n", indent);
      }
      lastTurn = turn;
    }
    fprintf(w, "%s#%-5d t%-2d  %-16s %s\n", indent, e.seq ?? 0, turn, e.type, traceSummary(e));
    if (e.type !== "sub_agent_start") {
      continue;
    }
    const p = {} as subAgentPayload;
    unpack(e, p);
    if (p.sub_id === undefined || p.sub_id === "" || seen.has(p.sub_id)) {
      continue;
    }
    seen.add(p.sub_id);
    let child: SessionEvent[] | null;
    try {
      child = fetch(p.sub_id);
    } catch (err) {
      fprintf(w, "%s    └─ sub-agent %s — trace unavailable: %v\n", indent, p.sub_id, err);
      continue;
    }
    if (!child || child.length === 0) {
      fprintf(w, "%s    └─ sub-agent %s — no events recorded\n", indent, p.sub_id);
      continue;
    }
    renderTraceNode(w, p.sub_id, child, indent + "    ", false, fetch, seen);
  }
}

// filterTurn keeps only events belonging to the given turn.
export function filterTurn(events: SessionEvent[] | null, turn: number): SessionEvent[] | null {
  let kept: SessionEvent[] | null = null;
  for (const e of events ?? []) {
    if ((e.turn ?? 0) === turn) {
      (kept ??= []).push(e);
    }
  }
  return kept;
}

// traceSummary renders a one-line, type-specific summary of an event's payload.
export function traceSummary(e: SessionEvent): string {
  switch (e.type) {
    case "turn_start": {
      const p = {} as turnStartPayload;
      unpack(e, p);
      return sprintf("%s: %q", p.trigger ?? "", trunc(p.input ?? "", 60));
    }
    case "turn_end": {
      const p = {} as turnEndPayload;
      unpack(e, p);
      return sprintf("%s · %d tools · %dms", okOrErr(p.error ?? ""), p.tool_count ?? 0, p.duration_ms ?? 0);
    }
    case "llm_request": {
      const p = {} as llmRequestPayload;
      unpack(e, p);
      return sprintf(
        "call %d · %d/%d tok · tools: %s",
        p.llm_call_n ?? 0,
        p.tokens_used ?? 0,
        p.budget ?? 0,
        trunc((p.tool_names ?? []).join(","), 40),
      );
    }
    case "llm_response": {
      const p = {} as llmResponsePayload;
      unpack(e, p);
      let s = sprintf("call %d · %s · %d tool call(s)", p.llm_call_n ?? 0, p.stop_reason ?? "", (p.tool_calls ?? []).length);
      if (p.text) {
        s += " · " + sprintf("%q", trunc(p.text, 40));
      }
      return s;
    }
    case "tool_start": {
      const p = {} as toolStartPayload;
      unpack(e, p);
      return sprintf("%s %s", p.name ?? "", trunc(rawText(p.input), 50));
    }
    case "tool_end": {
      const p = {} as toolEndPayload;
      unpack(e, p);
      return sprintf("%s · %dms · %s%s", p.name ?? "", p.duration_ms ?? 0, okOrErr(p.error ?? ""), attemptsSuffix(p.attempts ?? 0));
    }
    case "tool_http": {
      const p = {} as toolHTTPPayload;
      unpack(e, p);
      if (p.error) {
        // The refusal reason is the whole value of the record here.
        return sprintf("%s %s ✗ %s", p.method ?? "", trunc(p.url ?? "", 50), trunc(p.error, 60));
      }
      let out = sprintf("%s %s → %d · %dB · %dms", p.method ?? "", trunc(p.url ?? "", 60), p.status ?? 0, p.bytes ?? 0, p.duration_ms ?? 0);
      if (p.truncated) {
        out += " · truncated";
      }
      return out;
    }
    case "context_update": {
      const p = {} as contextPayload;
      unpack(e, p);
      return sprintf("%d/%d tok", p.used ?? 0, p.budget ?? 0);
    }
    case "thinking": {
      const p = {} as { llm_call_n?: number };
      unpack(e, p);
      return sprintf("call %d", p.llm_call_n ?? 0);
    }
    case "sub_agent_start": {
      const p = {} as subAgentPayload;
      unpack(e, p);
      return sprintf("%s %q", trunc(p.sub_id ?? "", 12), trunc(p.task ?? "", 50));
    }
    case "sub_agent_end": {
      const p = {} as subAgentPayload;
      unpack(e, p);
      return sprintf("%s %s", trunc(p.sub_id ?? "", 12), p.status ?? "");
    }
    default:
      return "";
  }
}

export function formatReplay(w: Writer, agentID: string, all: SessionEvent[] | null, turn: number): void {
  let events: SessionEvent[] | null = null;
  for (const e of all ?? []) {
    if ((e.turn ?? 0) === turn) {
      (events ??= []).push(e);
    }
  }
  if (!events || events.length === 0) {
    fprintf(w, "no events for turn %d of %s\n", turn, agentID);
    return;
  }

  fprintf(w, "session %s · turn %d\n", agentID, turn);
  for (const e of events) {
    switch (e.type) {
      case "turn_start": {
        const p = {} as turnStartPayload;
        unpack(e, p);
        fprintf(w, "trigger: %s\ninput:   %s\n", p.trigger ?? "", trunc(p.input ?? "", 200));
        break;
      }
      case "llm_request": {
        const p = {} as llmRequestPayload;
        unpack(e, p);
        fprintf(w, "\n── LLM call %d ─────────────────────\n", p.llm_call_n ?? 0);
        fprintf(
          w,
          "request:  %d/%d tokens · %d msg window · tools: %s\n",
          p.tokens_used ?? 0,
          p.budget ?? 0,
          (p.messages ?? []).length,
          trunc((p.tool_names ?? []).join(", "), 60),
        );
        if (p.system) {
          fprintf(w, "system:   %s\n", trunc(p.system, 100));
        }
        break;
      }
      case "llm_response": {
        const p = {} as llmResponsePayload;
        unpack(e, p);
        fprintf(w, "response: stop=%s\n", p.stop_reason ?? "");
        if (p.text) {
          fprintf(w, "  text: %s\n", trunc(p.text, 200));
        }
        for (const tc of p.tool_calls ?? []) {
          fprintf(w, "  → call %s %s\n", tc.Name ?? "", trunc(rawText(tc.Input), 80));
        }
        break;
      }
      case "tool_end": {
        const p = {} as toolEndPayload;
        unpack(e, p);
        const status = okOrErr(p.error ?? "");
        fprintf(w, "\ntool %s  (%dms, %d attempt(s), %s)\n", p.name ?? "", p.duration_ms ?? 0, p.attempts ?? 0, status);
        if (p.error) {
          fprintf(w, "  error:  %s\n", trunc(p.error, 200));
        }
        fprintf(w, "  output: %s\n", trunc(p.output ?? "", 200));
        // An over-cap result: say how big it really was and where the full
        // text is, so the trace can be followed to the actual bytes.
        if (p.spill_path) {
          fprintf(w, "  spilled: %d chars → %s\n", p.output_chars ?? 0, p.spill_path);
        } else if (p.truncated) {
          fprintf(w, "  truncated: %d chars, full output not retained\n", p.output_chars ?? 0);
        }
        break;
      }
      case "tool_http": {
        // Printed before its tool_end, which is the order it happened in:
        // the request is part of how that call produced its output.
        const p = {} as toolHTTPPayload;
        unpack(e, p);
        if (p.error) {
          fprintf(w, "  http:   %s %s ✗ %s\n", p.method ?? "", trunc(p.url ?? "", 80), trunc(p.error, 90));
          break;
        }
        fprintf(
          w,
          "  http:   %s %s → %d · %d bytes · %dms\n",
          p.method ?? "",
          trunc(p.url ?? "", 100),
          p.status ?? 0,
          p.bytes ?? 0,
          p.duration_ms ?? 0,
        );
        break;
      }
      case "sub_agent_start": {
        const p = {} as subAgentPayload;
        unpack(e, p);
        fprintf(w, "\nsub-agent %s spawned: %s\n", trunc(p.sub_id ?? "", 16), trunc(p.task ?? "", 80));
        break;
      }
      case "sub_agent_end": {
        const p = {} as subAgentPayload;
        unpack(e, p);
        fprintf(w, "sub-agent %s %s\n", trunc(p.sub_id ?? "", 16), p.status ?? "");
        break;
      }
      case "turn_end": {
        const p = {} as turnEndPayload;
        unpack(e, p);
        fprintf(
          w,
          "\nresult (%s · %d tools · %dms): %s\n",
          okOrErr(p.error ?? ""),
          p.tool_count ?? 0,
          p.duration_ms ?? 0,
          trunc(p.result ?? "", 200),
        );
        if (p.error) {
          fprintf(w, "error: %s\n", trunc(p.error, 200));
        }
        break;
      }
    }
  }
}

export function okOrErr(errStr: string): string {
  if (errStr === "") {
    return "ok";
  }
  return "error";
}

export function attemptsSuffix(attempts: number): string {
  if (attempts > 1) {
    return " · " + String(attempts) + "x";
  }
  return "";
}
