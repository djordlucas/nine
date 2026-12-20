// Port of tests/evals/runner/replay.go.
//
// Track R — deterministic replay (docs/evals.md §4). A case's journal is recorded
// once from a live (or scripted) run and stored as a fixture; CI then re-executes
// it against a recorded provider/dispatcher and asserts the reproduced answers
// equal the recorded ones. This makes zero API/tool calls and guards the loop,
// dispatcher, and context assembly — the parts we own — not the model.
import fs from "node:fs/promises";
import path from "node:path";

import * as replay from "../../../src/replay/replay.js";
import type { SessionEvent } from "../../../src/memory/events.js";
import { errMsg } from "./case.js";

// ReplayDir returns the fixture directory for a case id under root
// (tests/evals/replay/<id>).
export function replayDir(root: string, id: string): string {
  return path.join(root, id);
}

// replayableEvents keeps only events belonging to a turn that has a turn_start,
// preserving order. A live journal carries turn-0 control-plane rows (supervisor
// events) that replay.fromEvents would otherwise treat as a spurious empty turn,
// making an extra LLM call the recording never scripted. Filtering to real turns
// keeps a fixture's replay deterministic.
export function replayableEvents(events: SessionEvent[]): SessionEvent[] {
  const realTurn = new Set<number>();
  for (const e of events) {
    if (e.type === "turn_start") {
      realTurn.add(e.turn ?? 0);
    }
  }
  return events.filter((e) => realTurn.has(e.turn ?? 0));
}

// journalFile is the fixture filename holding a recorded session's journal.
export const journalFile = "journal.json";

// RecordFixture writes res's journal to <dir>/journal.json, creating dir. It is
// how a Track-R fixture is captured: run the case live once, then persist the
// events the replay will re-execute. Only replayable turns are stored (see
// replayableEvents) so the fixture round-trips deterministically.
export async function recordFixture(dir: string, events: SessionEvent[]): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o755 });
  const filtered = replayableEvents(events);
  // JSON.stringify re-embeds each event's `payload` (unknown holding the parsed
  // JSON value) raw, same as Go's json.MarshalIndent over json.RawMessage.
  const b = JSON.stringify(filtered, null, "  ") + "\n";
  await fs.writeFile(path.join(dir, journalFile), b, { mode: 0o644 });
}

// LoadJournal reads a recorded journal fixture into events in seq order.
export async function loadJournal(dir: string): Promise<SessionEvent[]> {
  const b = await fs.readFile(path.join(dir, journalFile), "utf8");
  try {
    return JSON.parse(b) as SessionEvent[];
  } catch (err) {
    throw new Error(`${dir}: ${errMsg(err)}`, { cause: err });
  }
}

// ReplayResult is the outcome of re-executing a recorded fixture.
export class ReplayResult {
  constructor(
    readonly reproduced: string[], // answers produced by the replay, per turn
    readonly recorded: string[], // the recorded golden answers, per turn
    readonly divergence: string, // "" when reproduced == recorded; else the first mismatch
  ) {}

  // Pass reports whether the replay reproduced every recorded answer.
  pass(): boolean {
    return this.divergence === "";
  }
}

// ReplayFixture re-executes the recorded journal at dir against a recorded
// provider/dispatcher (src/replay) and compares the reproduced answers to
// the recorded ones. A mismatch means the loop/dispatcher/context code changed
// the recorded behavior — a real Track-R regression (or a fixture that must be
// deliberately re-recorded, docs/evals.md §4).
export async function replayFixture(signal: AbortSignal | undefined, dir: string): Promise<ReplayResult> {
  const events = await loadJournal(dir);
  let rec: replay.Recorded;
  try {
    rec = replay.fromEvents(replayableEvents(events));
  } catch (err) {
    throw new Error(`from events: ${errMsg(err)}`, { cause: err });
  }
  let reproduced: string[];
  try {
    reproduced = await replay.session(signal, rec);
  } catch (err) {
    throw new Error(`replay session: ${errMsg(err)}`, { cause: err });
  }

  const recorded = rec.turns.map((t) => t.result);

  return new ReplayResult(reproduced, recorded, firstDivergence(reproduced, recorded));
}

// firstDivergence returns a description of the first turn whose reproduced answer
// differs from the recorded one (trimmed), or "" if all match. A differing turn
// count is itself a divergence.
function firstDivergence(reproduced: string[], recorded: string[]): string {
  if (reproduced.length !== recorded.length) {
    return `turn count: reproduced ${reproduced.length}, recorded ${recorded.length}`;
  }
  for (let i = 0; i < recorded.length; i++) {
    const got = (reproduced[i] ?? "").trim();
    const want = (recorded[i] ?? "").trim();
    if (got !== want) {
      return `turn ${i + 1}: reproduced ${JSON.stringify(got)}, recorded ${JSON.stringify(want)}`;
    }
  }
  return "";
}
