// Package replay reconstructs a Nine session from its durable event journal and
// re-executes it deterministically, feeding the recorded llm.Responses and tool
// outputs back into a real agent loop instead of hitting a live LLM or running
// real tools (adr/event-log.md §3(2), §10, §11 v3).
//
// This is "re-execution from recorded responses", not "press play against
// production": a RecordedProvider returns the logged response for each inner LLM
// call and a recorded dispatcher returns the logged tool observation, so a
// recorded real session replays with no side effects — the automatic form of
// the hand-written scriptedProvider used across the test suite. Recording once
// and asserting the replay reproduces the same answers gives golden-transcript
// regression tests.
//
// Recorded is not safe for concurrent use; replay runs a session's turns
// sequentially on one loop (recorded sub-agent results are returned inline, so
// nothing is re-spawned).
//
// Ported from internal/replay/replay.go.
import * as llm from "../llm/index.js";
import { newBuilder } from "../context/index.js";
import type { SessionEvent } from "../memory/events.js";
// The agent package is being ported concurrently; expected symbols (TS2307
// until it lands): ../agent/dispatcher.js exports class Dispatcher with
// injectHandler(name, handler) and newDispatcher(); ../agent/loop.js exports
// Config (camelCase fields, e.g. systemCore), newLoop(cfg, builder, queue,
// dispatcher) and class Loop with async run(signal, userText).
import { newDispatcher, type Dispatcher } from "../agent/dispatcher.js";
import { newLoop } from "../agent/loop.js";

// RecordedTurn is one turn's replay input and its recorded final answer.
// Internal (never marshaled — no json tags in Go), so fields are camelCase.
export interface RecordedTurn {
  input: string; // the exact text handed to loop.run (post-notification prepend)
  trigger: string; // "user" | "idle"
  result: string; // the recorded final answer, used as the golden expectation
}

// Recorded is a session's journal grouped for re-execution: the per-turn inputs
// and, flattened in execution (seq) order across the whole session, the LLM
// responses and tool observations to feed back.
export class Recorded {
  turns: RecordedTurn[] = [];
  // Unexported in Go: responses, toolOut, toolNames — private here, so the
  // package-level fromEvents goes through the static below.
  private responses: llm.Response[] = [];
  private toolOut: string[] = [];
  private toolNames: string[] = [];

  // fromEvents groups a flat, seq-ordered journal (as returned by
  // memory.SessionEventsByAgent) into a Recorded ready to replay. It
  // reconstructs llm.Responses from llm_response payloads and tool
  // observations from tool_end payloads, in journal order.
  static fromEvents(events: SessionEvent[] | null | undefined): Recorded {
    const rec = new Recorded();
    const inputs = new Map<number, string>();
    const triggers = new Map<number, string>();
    const results = new Map<number, string>();
    const order: number[] = [];
    const seen = new Set<number>();

    for (const e of events ?? []) {
      const turn = e.turn ?? 0;
      if (!seen.has(turn)) {
        seen.add(turn);
        order.push(turn);
      }
      const seq = e.seq ?? 0;
      switch (e.type) {
        case "turn_start": {
          const p = payloadObject(e.payload, "turn_start", seq);
          inputs.set(turn, strField(p, "input", "turn_start", seq));
          triggers.set(turn, strField(p, "trigger", "turn_start", seq));
          break;
        }
        case "turn_end": {
          const p = payloadObject(e.payload, "turn_end", seq);
          results.set(turn, strField(p, "result", "turn_end", seq));
          break;
        }
        case "llm_response": {
          const p = payloadObject(e.payload, "llm_response", seq);
          rec.responses.push({
            ...llm.emptyResponse(), // ThinkingUsed/Usage stay at the Go zero value
            text: strField(p, "text", "llm_response", seq),
            toolCalls: toolCallsField(p, "llm_response", seq),
            stopReason: strField(p, "stop_reason", "llm_response", seq),
          });
          break;
        }
        case "tool_end": {
          const p = payloadObject(e.payload, "tool_end", seq);
          rec.toolOut.push(strField(p, "output", "tool_end", seq));
          rec.toolNames.push(strField(p, "name", "tool_end", seq));
          break;
        }
      }
    }

    for (const t of order) {
      rec.turns.push({
        input: inputs.get(t) ?? "", // Go map zero value for a missing turn
        trigger: triggers.get(t) ?? "",
        result: results.get(t) ?? "",
      });
    }
    return rec;
  }

  // provider returns an llm.Provider that ignores each request and returns the
  // recorded responses in order. It errors if the loop asks for more responses
  // than were recorded (a sign replay diverged).
  provider(): llm.Provider {
    let i = 0;
    return llm.providerFunc(async (_signal, _req) => {
      if (i >= this.responses.length) {
        throw new Error(`replay: exhausted ${this.responses.length} recorded LLM responses`);
      }
      const resp = this.responses[i]!;
      i++;
      return resp;
    });
  }

  // dispatcher returns an agent.Dispatcher whose every recorded tool name
  // resolves to a handler that returns the recorded observations in order,
  // sharing one cursor so outputs are consumed in dispatch order regardless of
  // tool name. No real tool runs.
  dispatcher(): Dispatcher {
    const d = newDispatcher();
    let i = 0;
    const handler = async (_signal: AbortSignal | undefined, _input: unknown): Promise<string> => {
      if (i >= this.toolOut.length) {
        throw new Error(`replay: exhausted ${this.toolOut.length} recorded tool outputs`);
      }
      const out = this.toolOut[i]!;
      i++;
      return out;
    };
    const registered = new Set<string>();
    for (const name of this.toolNames) {
      if (!registered.has(name)) {
        registered.add(name);
        d.injectHandler(name, handler);
      }
    }
    return d;
  }
}

// fromEvents is the Go package-level replay.FromEvents (see Recorded.fromEvents).
export function fromEvents(events: SessionEvent[] | null | undefined): Recorded {
  return Recorded.fromEvents(events);
}

// session re-executes every recorded turn on a fresh loop wired to the recorded
// provider and dispatcher, returning the answers produced. No live LLM or tool
// call occurs; a divergence (more calls than recorded) surfaces as an error.
export async function session(signal: AbortSignal | undefined, rec: Recorded): Promise<string[]> {
  const builder = newBuilder({ budget: 1_000_000 });
  const queue = llm.newQueue(rec.provider(), 1);
  const loop = newLoop({ systemCore: "replay" }, builder, queue, rec.dispatcher());

  const answers: string[] = [];
  for (let i = 0; i < rec.turns.length; i++) {
    const t = rec.turns[i]!;
    let ans: string;
    try {
      ans = await loop.run(signal, t.input);
    } catch (err) {
      // Go returns the partial answers alongside the error; keep them reachable
      // on the thrown error so a caller can still see how far replay got.
      const e = new Error(`replay turn ${i + 1}: ${errorMessage(err)}`, { cause: err }) as Error & {
        answers?: string[];
      };
      e.answers = answers;
      throw e;
    }
    answers.push(ans);
  }
  return answers;
}

// errorMessage renders an unknown thrown value the way %w / %v renders an error.
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// goJSONType names a decoded JSON value the way encoding/json's
// UnmarshalTypeError names its Value ("bool", not "boolean").
function goJSONType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  switch (typeof v) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "bool";
    default:
      return "object";
  }
}

// payloadObject decodes an event payload the way json.Unmarshal into a struct
// does: payloads are json.RawMessage in Go (raw JSON text) and unknown here
// (the parsed value), but in-memory callers may still pass raw JSON text, so a
// string is parsed first. The result must be a JSON object.
function payloadObject(payload: unknown, label: string, seq: number): Record<string, unknown> {
  let v = payload;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch (err) {
      throw new Error(`${label} seq ${seq}: ${errorMessage(err)}`);
    }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new Error(`${label} seq ${seq}: json: cannot unmarshal ${goJSONType(v)} into Go value of type struct`);
  }
  return v as Record<string, unknown>;
}

// jsonKey reads key from a decoded payload object the way encoding/json matches
// struct fields: exact tag/field-name match first, then case-insensitive.
function jsonKey(obj: Record<string, unknown>, key: string): unknown {
  if (Object.hasOwn(obj, key)) return obj[key];
  const lower = key.toLowerCase();
  for (const k of Object.keys(obj)) {
    if (k.toLowerCase() === lower) return obj[k];
  }
  return undefined;
}

// strField reads a string field; an absent or null key leaves the Go zero value
// "", and a wrong-typed value errors like encoding/json.
function strField(obj: Record<string, unknown>, key: string, label: string, seq: number): string {
  const v = jsonKey(obj, key);
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") {
    throw new Error(
      `${label} seq ${seq}: json: cannot unmarshal ${goJSONType(v)} into Go struct field .${key} of type string`,
    );
  }
  return v;
}

// toolCallsField reads the tool_calls array of an llm_response payload.
// llm.ToolCall has no json tags, so its recorded keys are ID/Name/Input —
// matched by unmarshaling straight back into llm.ToolCall (case-insensitive,
// as encoding/json matches field names).
function toolCallsField(obj: Record<string, unknown>, label: string, seq: number): llm.ToolCall[] | null {
  const v = jsonKey(obj, "tool_calls");
  if (v === undefined || v === null) return null; // Go nil slice
  if (!Array.isArray(v)) {
    throw new Error(
      `${label} seq ${seq}: json: cannot unmarshal ${goJSONType(v)} into Go struct field .tool_calls of type []llm.ToolCall`,
    );
  }
  const calls: llm.ToolCall[] = [];
  for (const el of v) {
    if (typeof el !== "object" || el === null || Array.isArray(el)) {
      throw new Error(`${label} seq ${seq}: json: cannot unmarshal ${goJSONType(el)} into Go value of type llm.ToolCall`);
    }
    const c = el as Record<string, unknown>;
    const call: llm.ToolCall = {
      ID: strField(c, "ID", label, seq),
      Name: strField(c, "Name", label, seq),
    };
    const input = jsonKey(c, "input"); // json:"input,omitempty": absent key → nil RawMessage
    if (input !== undefined) call.input = input;
    calls.push(call);
  }
  return calls;
}
