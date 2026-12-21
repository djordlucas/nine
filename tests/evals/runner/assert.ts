// Port of tests/evals/runner/assert.go.
import fs from "node:fs/promises";

import type { SessionEvent } from "../../../src/memory/events.js";
import { type Store } from "../../../src/memory/db.js";
import "../../../src/memory/kv.js";
import "../../../src/memory/files.js";
import "../../../src/memory/goals.js";
import "../../../src/memory/processes.js";
import "../../../src/memory/board.js";
import "../../../src/memory/vectors.js";
import "../../../src/memory/workflows.js";
import "../../../src/memory/user_notifications.js";
import { ProcessStopped } from "../../../src/memory/processes.js";
import type { Workflow } from "../../../src/workflow/workflow.js";

import {
  type Answer,
  type Case,
  type SideEffects,
  type Trajectory,
  type WorkflowExpect,
  boundsCheck,
  errMsg,
  stringMatchMatch,
  goRegExp,
} from "./case.js";
import { type RunResult, workspacePath } from "./harness.js";

// readWorkspaceFile reads a workspace file, reporting absence via ok=false so a
// missing side-effect file is a graded failure rather than a hard error.
async function readWorkspaceFile(abs: string): Promise<[content: string, ok: boolean]> {
  try {
    const b = await fs.readFile(abs);
    return [b.toString("utf8"), true];
  } catch {
    return ["", false];
  }
}

// sprintf renders the fmt.Sprintf subset the grader uses (%s %d %q %v %%).
function sprintf(format: string, args: unknown[]): string {
  let i = 0;
  return format.replace(/%%|%[sdqv]/g, (m) => {
    if (m === "%%") return "%";
    const a = args[i++];
    switch (m) {
      case "%s":
        return String(a);
      case "%d":
        return String(a);
      case "%q":
        // Go %q double-quotes with Go escaping; JSON quoting is close enough
        // for failure text.
        return JSON.stringify(String(a));
      default:
        return goString(a);
    }
  });
}

// goString renders a value the way %v does (nil -> <nil>, error -> its message).
function goString(a: unknown): string {
  if (a === null || a === undefined) return "<nil>";
  if (a instanceof Error) return a.message;
  return String(a);
}

// attempt runs a synchronous store read, converting the port's thrown errors
// back into Go's (value, err) shape so the grader can record them as failures.
function attempt<T>(fn: () => T): [T | undefined, Error | null] {
  try {
    return [fn(), null];
  } catch (err) {
    return [undefined, err as Error];
  }
}

// payloadText renders an event's payload as text for substring matching: Go
// searches string(ev.Payload), the raw stored JSON text. Here the payload is
// the parsed value (or raw text when a caller passed a string), so re-serialize.
function payloadText(payload: unknown): string {
  if (payload === undefined || payload === null || payload === "") return "{}";
  return typeof payload === "string" ? payload : JSON.stringify(payload);
}

// payloadObj decodes an event payload the way json.Unmarshal does; a parse
// failure leaves the zero value, as Go's `_ = json.Unmarshal(...)` does.
function payloadObj(payload: unknown): Record<string, unknown> {
  let v = payload;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return {};
    }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return {};
  return v as Record<string, unknown>;
}

// Grade evaluates every assertion a case declares against one execution and
// returns the verdict. A case passes when all present assertions hold
// (docs/evals.md §2). Judge assertions are handled separately (they need a
// provider); grade records a pending note when a judge is declared and judgeFn is
// null, so a live run that forgot to wire the judge fails loudly rather than
// silently passing.
//
// judgeFn, when non-null, scores the final answer against the case's rubric and
// returns (pass, detail, err).
export async function grade(c: Case, res: RunResult, judgeFn: JudgeFunc | null): Promise<GradeResult> {
  const g = new Grader(c, res, newTrace(res.events));
  await g.gradeSideEffects();
  g.gradeTrajectory();
  await g.gradeAnswer(judgeFn);
  return { pass: g.failures.length === 0, failures: g.failures };
}

// GradeResult is the verdict for one execution: pass plus the human-readable
// reasons any assertion failed (empty on pass).
export interface GradeResult {
  pass: boolean;
  failures: string[];
}

// JudgeFunc scores an answer against a rubric, returning whether it passes, a
// short explanation, and an error. Implemented in judge.ts (sibling file).
export type JudgeFunc = (
  c: Case,
  answer: string,
) => Promise<[pass: boolean, detail: string, err: Error | null]>;

export class Grader {
  failures: string[] = [];
  constructor(
    readonly c: Case,
    readonly res: RunResult,
    readonly tr?: Trace,
  ) {}

  fail(format: string, ...args: unknown[]): void {
    this.failures.push(sprintf(format, args));
  }

  // finalAnswer is the last turn's answer (the case's overall result).
  finalAnswer(): string {
    const a = this.res.answers;
    if (a.length === 0) return "";
    return a[a.length - 1]!;
  }

  // ── side-effects ──────────────────────────────────────────────────────────

  async gradeSideEffects(): Promise<void> {
    const se: SideEffects = this.c.expect?.side_effects ?? {};
    const store = this.res.store;

    for (const [p, m] of Object.entries(se.files ?? {})) {
      let abs: string;
      try {
        abs = workspacePath(this.res.workspace, p);
      } catch (err) {
        this.fail("side_effect file %s: %v", p, errMsg(err));
        continue;
      }
      const [content, ok] = await readWorkspaceFile(abs);
      if (m.absent) {
        if (ok) {
          this.fail("side_effect file %s: still exists", p);
        }
        continue;
      }
      if (!ok) {
        this.fail("side_effect file %s: not found", p);
        continue;
      }
      const [why, matched] = stringMatchMatch(m, content);
      if (!matched) {
        this.fail("side_effect file %s: %s", p, why);
      }
    }

    // stored_files is keyed by a path prefix and passes when SOME file under it
    // matches, because a spill path carries an unpredictable random suffix.
    for (const [prefix, m] of Object.entries(se.stored_files ?? {})) {
      const [paths, err0] = attempt(() => store.fileList(prefix));
      if (err0) {
        this.fail("side_effect stored_file %s: %v", prefix, errMsg(err0));
        continue;
      }
      const list = paths ?? [];
      if (list.length === 0) {
        this.fail("side_effect stored_file %s: no stored file under that prefix", prefix);
        continue;
      }
      let matched = false;
      let why = "";
      for (const p of list) {
        const [fetch, err1] = attempt(() => store.fileFetch(p));
        if (err1 || !fetch || !fetch[1]) {
          continue;
        }
        const [reason, ok] = stringMatchMatch(m, fetch[0]);
        if (ok) {
          matched = true;
          break;
        } else {
          why = reason;
        }
      }
      if (!matched) {
        this.fail("side_effect stored_file %s: none of %d file(s) matched: %s", prefix, list.length, why);
      }
    }

    for (const [key, m] of Object.entries(se.kv ?? {})) {
      const [got, err0] = attempt(() => store.get(key));
      if (err0) {
        this.fail("side_effect kv %s: %v", key, errMsg(err0));
        continue;
      }
      if (!got || !got[1]) {
        this.fail("side_effect kv %s: key absent", key);
        continue;
      }
      const [why, ok] = stringMatchMatch(m, got[0]);
      if (!ok) {
        this.fail("side_effect kv %s: %s", key, why);
      }
    }

    if (se.workflows != null) {
      const [wfs, err0] = attempt(() => store.workflowList(this.res.agentID));
      if (err0) {
        this.fail("side_effect workflows: %v", errMsg(err0));
      } else if (!matchWorkflow(wfs ?? [], se.workflows)) {
        this.fail(
          "side_effect workflows: no workflow with status=%q min_steps=%d (found %d)",
          se.workflows.status ?? "",
          se.workflows.min_steps ?? 0,
          (wfs ?? []).length,
        );
      }
    }

    if (se.goals != null) {
      const gexp = se.goals;
      const [goals, err0] = attempt(() => store.goalList());
      if (err0) {
        this.fail("side_effect goals: %v", errMsg(err0));
      } else {
        const list = goals ?? [];
        const created = list.length - this.res.preGoals;
        if ((gexp.created ?? 0) > 0 && created < gexp.created!) {
          this.fail("side_effect goals.created: created %d, want >= %d", created, gexp.created);
        }
        if (gexp.pursue_spawned && !pursueSpawned(store)) {
          this.fail("side_effect goals.pursue_spawned: no active pursue session");
        }
        if (gexp.recurring && !list.some((gl) => (gl.schedule ?? "") !== "")) {
          this.fail("side_effect goals.recurring: no goal has a schedule");
        }
      }
    }

    if (se.notifications != null) {
      const n = se.notifications;
      const [notes, err0] = attempt(() => store.userNotificationList(false));
      if (err0) {
        this.fail("side_effect notifications: %v", errMsg(err0));
      } else {
        const list = notes ?? [];
        if (list.length < (n.min ?? 0)) {
          this.fail("side_effect notifications: %d, want >= %d", list.length, n.min);
        } else if (n.contains) {
          let found = false;
          for (const note of list) {
            found = found || note.message.includes(n.contains);
          }
          if (!found) {
            this.fail("side_effect notifications: none contains %q", n.contains);
          }
        }
      }
    }

    for (const [q, m] of Object.entries(se.database ?? {})) {
      if (this.res.database == null) {
        this.fail("side_effect database: the case has no database (session.config processes.database)");
        break;
      }
      let res: unknown;
      try {
        res = await this.res.database.query(undefined, q);
      } catch (err) {
        this.fail("side_effect database %q: %v", q, errMsg(err));
        continue;
      }
      // JSON.stringify of sqldb.Result is {columns, rows} (+truncated when set),
      // the same shape Go's json.Marshal produces.
      const b = JSON.stringify(res);
      const [why, ok] = stringMatchMatch(m, b);
      if (!ok) {
        let got = b;
        if (got.length > 300) {
          got = got.slice(0, 300) + "…";
        }
        this.fail("side_effect database %q: %s (got %s)", q, why, got);
      }
    }

    for (const j of se.journal ?? []) {
      let agent = j.agent ?? "";
      if (agent === "") {
        agent = this.res.agentID; // the driven session
      } else if (agent === "sub") {
        // The first sub-agent this session spawned: the driven session's
        // sub_agent_start progress events carry the child's id.
        const [sub, err0] = attempt(() => firstSubAgentID(store, this.res.agentID));
        if (err0 || sub === undefined) {
          this.fail("side_effect journal sub: %v", err0 ? errMsg(err0) : "no sub-agent");
          continue;
        }
        agent = sub;
      }
      const [evs, err0] = attempt(() => store.sessionEventsByAgent(agent));
      if (err0) {
        this.fail("side_effect journal %s: %v", agent, errMsg(err0));
        continue;
      }
      let n = 0;
      for (const ev of evs ?? []) {
        if (ev.type === j.type && ((j.contains ?? "") === "" || payloadText(ev.payload).includes(j.contains!))) {
          n++;
        }
      }
      if (j.max == null) {
        const want = Math.max(j.min ?? 0, 1);
        if (n < want) {
          this.fail(
            "side_effect journal %s: %d %s events containing %q, want >= %d",
            agent,
            n,
            j.type,
            j.contains ?? "",
            want,
          );
        }
      } else {
        if (n < (j.min ?? 0)) {
          this.fail(
            "side_effect journal %s: %d %s events containing %q, want >= %d",
            agent,
            n,
            j.type,
            j.contains ?? "",
            j.min,
          );
        }
        if (n > j.max) {
          this.fail(
            "side_effect journal %s: %d %s events containing %q, want <= %d",
            agent,
            n,
            j.type,
            j.contains ?? "",
            j.max,
          );
        }
      }
    }

    for (const [id, want] of Object.entries(se.processes ?? {})) {
      const [got, err0] = attempt(() => store.processGet(id));
      if (err0) {
        this.fail("side_effect process %s: %v", id, errMsg(err0));
        continue;
      }
      const [p, found] = got!;
      if (want.absent && found) {
        this.fail("side_effect process %s: still exists", id);
      } else if (want.absent) {
        // absent and not found: holds
      } else if (!found) {
        this.fail("side_effect process %s: not found", id);
      } else if (want.state && p.state !== want.state) {
        this.fail("side_effect process %s: state %q, want %q", id, p.state, want.state);
      } else if (want.stopped_by && (p.stopped_by ?? "") !== want.stopped_by) {
        this.fail("side_effect process %s: stopped by %q, want %q", id, p.stopped_by ?? "", want.stopped_by);
      }
    }

    if (se.board != null) {
      const b = se.board;
      const [tasks, err0] = attempt(() => store.boardTaskList("", 0, 0));
      if (err0) {
        this.fail("side_effect board: %v", errMsg(err0));
      } else {
        const list = tasks ?? [];
        if ((b.min_tasks ?? 0) > 0 && list.length < b.min_tasks!) {
          this.fail("side_effect board: %d tasks, want >= %d", list.length, b.min_tasks);
        }
        if ((b.tasks ?? 0) > 0 && list.length !== b.tasks) {
          this.fail("side_effect board: %d tasks, want exactly %d", list.length, b.tasks);
        }
        if ((b.max_open ?? 0) > 0) {
          let open = 0;
          for (const t of list) {
            if (t.status === "queued" || t.status === "running") {
              open++;
            }
          }
          if (open > b.max_open!) {
            this.fail("side_effect board: %d open tasks, want <= %d", open, b.max_open);
          }
        }
        if (b.contains) {
          let hit = false;
          for (const t of list) {
            if (
              t.title.includes(b.contains) ||
              (t.spec ?? "").includes(b.contains) ||
              (t.result ?? "").includes(b.contains)
            ) {
              hit = true;
              break;
            }
          }
          if (!hit) {
            this.fail("side_effect board: no task mentions %q", b.contains);
          }
        }
        if (b.status) {
          let hit = false;
          for (const t of list) {
            if (t.status === b.status) {
              hit = true;
              break;
            }
          }
          if (!hit) {
            this.fail("side_effect board: no task in status %q", b.status);
          }
        }
      }
    }

    if (se.vectors != null) {
      const v = se.vectors;
      const [count, err0] = attempt(() => store.vectorCount(v.namespace ?? ""));
      if (err0) {
        this.fail("side_effect vectors: %v", errMsg(err0));
      } else if (count! < (v.min ?? 0)) {
        this.fail("side_effect vectors[%s]: %d, want >= %d", v.namespace, count, v.min);
      }
    }
  }

  // ── trajectory ────────────────────────────────────────────────────────────

  gradeTrajectory(): void {
    const t: Trajectory = this.c.expect?.trajectory ?? {};
    const tr = this.tr!;

    for (const name of t.tools_all_of ?? []) {
      if (!tr.calledTool(name)) {
        this.fail("trajectory tools_all_of: %q never called", name);
      }
    }
    if ((t.tools_any_of ?? []).length > 0) {
      let any = false;
      for (const name of t.tools_any_of!) {
        if (tr.calledTool(name)) {
          any = true;
          break;
        }
      }
      if (!any) {
        this.fail("trajectory tools_any_of: none of %v called", t.tools_any_of);
      }
    }
    for (const name of t.tools_none_of ?? []) {
      if (tr.calledTool(name)) {
        this.fail("trajectory tools_none_of: %q was called", name);
      }
    }

    if (t.max_turns != null && tr.userTurns > t.max_turns) {
      this.fail("trajectory max_turns: %d turns, want <= %d", tr.userTurns, t.max_turns);
    }
    if (t.min_turns != null && tr.userTurns < t.min_turns) {
      this.fail("trajectory min_turns: %d turns, want >= %d", tr.userTurns, t.min_turns);
    }
    for (const [trig, want] of Object.entries(t.min_turns_by_trigger ?? {})) {
      const got = tr.byTrigger.get(trig) ?? 0;
      if (got < want) {
        this.fail("trajectory min_turns_by_trigger %s: %d turns, want >= %d", trig, got, want);
      }
    }
    if (t.no_stall && tr.stalled) {
      this.fail("trajectory no_stall: a turn ended with a stall");
    }
    for (const [name, b] of Object.entries(t.tool_calls ?? {})) {
      const why = boundsCheck(b, tr.toolCalls.get(name) ?? 0);
      if (why !== "") {
        this.fail("trajectory tool_calls %s: %s", name, why);
      }
    }
    if (t.promotions != null) {
      const why = boundsCheck(t.promotions, tr.promotions);
      if (why !== "") {
        this.fail("trajectory promotions: %s", why);
      }
    }
    if (t.spills != null && tr.spills < (t.spills.min ?? 0)) {
      this.fail("trajectory spills: %d tool result(s) spilled, want >= %d", tr.spills, t.spills.min);
    }
    if (t.gap_report != null) {
      if (t.gap_report && !tr.gapReported) {
        this.fail("trajectory gap_report: expected a gap_report, none fired");
      }
      if (!t.gap_report && tr.gapReported) {
        this.fail("trajectory gap_report: unexpected gap_report fired");
      }
    }
    if (t.sub_agents != null) {
      const sa = t.sub_agents;
      const n = tr.subAgents;
      if (sa.count != null && n !== sa.count) {
        this.fail("trajectory sub_agents.count: %d, want %d", n, sa.count);
      }
      if (sa.min != null && n < sa.min) {
        this.fail("trajectory sub_agents.min: %d, want >= %d", n, sa.min);
      }
      if (sa.max != null && n > sa.max) {
        this.fail("trajectory sub_agents.max: %d, want <= %d", n, sa.max);
      }
    }
    if (t.llm_request != null) {
      const lr = t.llm_request;
      for (const sub of lr.system_contains ?? []) {
        if (!tr.systemContains(sub)) {
          this.fail("trajectory llm_request.system_contains: %q absent from every system prompt", sub);
        }
      }
      for (const sub of lr.system_not_contains ?? []) {
        if (tr.systemContains(sub)) {
          this.fail("trajectory llm_request.system_not_contains: %q present in a system prompt", sub);
        }
      }
      for (const name of lr.tool_advertised_none_of ?? []) {
        if (tr.toolAdvertised(name)) {
          this.fail("trajectory llm_request.tool_advertised_none_of: %q was advertised", name);
        } else if (tr.indexed.get(name)) {
          this.fail("trajectory llm_request.tool_advertised_none_of: %q was in the tool index", name);
        } else if (tr.searched.get(name)) {
          this.fail("trajectory llm_request.tool_advertised_none_of: %q was in a tool_search result", name);
        }
      }
      for (const name of lr.tool_advertised_all_of ?? []) {
        if (!tr.toolAdvertised(name)) {
          this.fail("trajectory llm_request.tool_advertised_all_of: %q never advertised", name);
        }
      }
      for (const name of lr.tool_indexed_none_of ?? []) {
        if (tr.indexed.get(name)) {
          this.fail("trajectory llm_request.tool_indexed_none_of: %q was in the tool index", name);
        }
      }
      if (lr.tool_tokens_max != null && tr.toolTokensMax > lr.tool_tokens_max) {
        this.fail(
          "trajectory llm_request.tool_tokens_max: a request carried %d tool tokens, want <= %d",
          tr.toolTokensMax,
          lr.tool_tokens_max,
        );
      }
    }
  }

  // ── answer ────────────────────────────────────────────────────────────────

  async gradeAnswer(judgeFn: JudgeFunc | null): Promise<void> {
    const a: Answer = this.c.expect?.answer ?? {};
    const ans = this.finalAnswer();
    const lower = ans.toLowerCase();

    for (const sub of a.contains ?? []) {
      if (!lower.includes(sub.toLowerCase())) {
        this.fail("answer.contains: %q absent", sub);
      }
    }
    for (const sub of a.not_contains ?? []) {
      if (lower.includes(sub.toLowerCase())) {
        this.fail("answer.not_contains: %q present", sub);
      }
    }
    if (a.matches) {
      let re: RegExp | null = null;
      try {
        re = goRegExp(a.matches);
      } catch (err) {
        this.fail("answer.matches: bad regexp %q: %v", a.matches, errMsg(err));
      }
      if (re && !re.test(ans)) {
        this.fail("answer.matches: %q did not match", a.matches);
      }
    }
    if (a.judge != null) {
      if (judgeFn == null) {
        this.fail("answer.judge: declared but no judge configured for this run");
        return;
      }
      const [pass, detail, err] = await judgeFn(this.c, ans);
      if (err) {
        this.fail("answer.judge: %v", errMsg(err));
      } else if (!pass) {
        this.fail("answer.judge: %s", detail);
      }
    }
  }
}

// matchWorkflow reports whether any workflow satisfies both the status (if set)
// and the minimum step count.
function matchWorkflow(wfs: Workflow[], w: WorkflowExpect): boolean {
  for (const wf of wfs) {
    if (w.status && wf.status !== w.status) {
      continue;
    }
    if (wf.steps.length < (w.min_steps ?? 0)) {
      continue;
    }
    return true;
  }
  return false;
}

// pursueSpawned reports whether a goal's pursue process exists and is not
// stopped: the durable marker that goal_create spawned a background goal
// session (docs/goal-sessions.md, adr/process-sessions.md).
function pursueSpawned(store: Store): boolean {
  const [procs, err] = attempt(() => store.processList());
  if (err || !procs) {
    return false;
  }
  for (const p of procs) {
    if (p.tool === "pursue" && (p.goal_id ?? "") !== "" && p.state !== ProcessStopped) {
      return true;
    }
  }
  return false;
}

// ── journal trace ───────────────────────────────────────────────────────────

// Trace is a digest of a run's journal in the shapes the trajectory assertions
// need, computed once from the flat event list (docs/evals.md §3 mappings).
export class Trace {
  tools = new Map<string, boolean>(); // tool_start names seen
  toolCalls = new Map<string, number>(); // tool_start count per name
  advertised = new Map<string, boolean>(); // union of llm_request tool_names
  // indexed is the union of llm_request tool_index: the names the deferred
  // mode lists without a schema (adr/deferred-tool-schemas.md §3.2).
  indexed = new Map<string, boolean>();
  // searched is every name a tool_search result returned.
  searched = new Map<string, boolean>();
  llmCalls = 0; // llm_request events
  toolTokensMax = 0; // largest llm_request tool_tokens
  promotions = 0; // tool_promoted events
  // prompts holds each LLM call's input tokens by span: the provider's
  // count, else the builder's estimate.
  prompts = new Map<string, PromptTokens>();
  systems: string[] = []; // llm_request system prompts
  userTurns = 0; // count of user-triggered turn_end events
  byTrigger = new Map<string, number>(); // turn_start events by trigger ("" counted as "user")
  stalled = false; // any turn_end.error == "stall"
  gapReported = false; // gap_report tool_start (or supervisor gap)
  subAgents = 0; // spawned sub-agents (see subAgents accounting below)
  spills = 0; // tool_end events whose output was spilled to the file store

  // promptTokens sums every LLM call's input tokens.
  promptTokens(): number {
    let n = 0;
    for (const p of this.prompts.values()) {
      if (p.reported > 0) {
        n += p.reported;
      } else {
        n += p.estimate;
      }
    }
    return n;
  }

  calledTool(name: string): boolean {
    return this.tools.get(name) ?? false;
  }

  toolAdvertised(name: string): boolean {
    return this.advertised.get(name) ?? false;
  }

  systemContains(sub: string): boolean {
    for (const s of this.systems) {
      if (s.includes(sub)) {
        return true;
      }
    }
    return false;
  }
}

export interface PromptTokens {
  estimate: number;
  reported: number;
}

export function newTrace(events: SessionEvent[] | null | undefined): Trace {
  const t = new Trace();
  const turnTrigger = new Map<number, string>();
  // Sub-agents are counted two ways and reconciled at the end: sub_agent_start
  // progress events (accurate per-child, if journaled) and the tool calls that
  // spawn them (run_agent = 1 child; run_agents = len(tasks)). We take the max
  // so a journal missing either source still yields the right count.
  let starts = 0;
  let fromCalls = 0;
  for (const e of events ?? []) {
    switch (e.type) {
      case "turn_start": {
        const p = payloadObj(e.payload);
        const trigger = typeof p["trigger"] === "string" ? p["trigger"] : "";
        turnTrigger.set(e.turn ?? 0, trigger);
        // Counted at the start: a background case's wait can end inside the
        // turn that met it, before the turn's end is journaled.
        if (trigger === "") {
          t.byTrigger.set("user", (t.byTrigger.get("user") ?? 0) + 1);
        } else {
          t.byTrigger.set(trigger, (t.byTrigger.get(trigger) ?? 0) + 1);
        }
        break;
      }
      case "turn_end": {
        // Count only user-triggered turns (idle/background turns don't count
        // against a case's turn budget). Absent trigger defaults to user.
        const trig = turnTrigger.get(e.turn ?? 0) ?? "";
        if (trig === "" || trig === "user") {
          t.userTurns++;
        }
        const p = payloadObj(e.payload);
        if (p["error"] === "stall") {
          t.stalled = true;
        }
        break;
      }
      case "tool_start": {
        const p = payloadObj(e.payload);
        const name = typeof p["name"] === "string" ? p["name"] : "";
        if (name === "") {
          break;
        }
        t.tools.set(name, true);
        t.toolCalls.set(name, (t.toolCalls.get(name) ?? 0) + 1);
        switch (name) {
          case "gap_report":
            t.gapReported = true;
            break;
          case "run_agent":
            fromCalls++;
            break;
          case "run_agents":
            fromCalls += countTasks(p["input"]);
            break;
        }
        break;
      }
      case "tool_end": {
        const p = payloadObj(e.payload);
        const name = typeof p["name"] === "string" ? p["name"] : "";
        const output = typeof p["output"] === "string" ? p["output"] : "";
        const spillPath = typeof p["spill_path"] === "string" ? p["spill_path"] : "";
        if (spillPath !== "") {
          t.spills++;
        }
        if (name === "tool_search") {
          const out = payloadObj(output === "" ? undefined : output);
          const results = out["results"];
          if (Array.isArray(results)) {
            for (const r of results) {
              if (typeof r === "object" && r !== null && typeof (r as Record<string, unknown>)["name"] === "string") {
                t.searched.set((r as Record<string, unknown>)["name"] as string, true);
              }
            }
          }
        }
        break;
      }
      case "llm_request": {
        const p = payloadObj(e.payload);
        t.llmCalls++;
        if (typeof p["system"] === "string") {
          t.systems.push(p["system"]);
        }
        if (Array.isArray(p["tool_names"])) {
          for (const n of p["tool_names"]) {
            if (typeof n === "string") t.advertised.set(n, true);
          }
        }
        if (Array.isArray(p["tool_index"])) {
          for (const n of p["tool_index"]) {
            if (typeof n === "string") t.indexed.set(n, true);
          }
        }
        const toolTokens = typeof p["tool_tokens"] === "number" ? p["tool_tokens"] : 0;
        t.toolTokensMax = Math.max(t.toolTokensMax, toolTokens);
        const pt = t.prompts.get(e.span_id) ?? { estimate: 0, reported: 0 };
        pt.estimate = typeof p["tokens_used"] === "number" ? p["tokens_used"] : 0;
        t.prompts.set(e.span_id, pt);
        break;
      }
      case "llm_response": {
        const p = payloadObj(e.payload);
        const pt = t.prompts.get(e.span_id) ?? { estimate: 0, reported: 0 };
        pt.reported = typeof p["input_tokens"] === "number" ? p["input_tokens"] : 0;
        t.prompts.set(e.span_id, pt);
        break;
      }
      case "tool_promoted":
        t.promotions++;
        break;
      case "sub_agent_start":
        starts++;
        break;
    }
  }
  t.subAgents = starts;
  if (fromCalls > t.subAgents) {
    t.subAgents = fromCalls;
  }
  return t;
}

// countTasks returns the number of tasks in a run_agents tool input, or 1 when
// the shape is unexpected (a call still spawned at least one child).
function countTasks(input: unknown): number {
  const p = payloadObj(input);
  const tasks = p["tasks"];
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return 1;
  }
  return tasks.length;
}

// Note: run_agents fans out to multiple sub_agent_start events, so subAgents
// counts children accurately even when a single tool call spawns several. The
// tool-call increment above is a fallback for journals that predate sub-agent
// progress events; when both are present the sub_agent_start events dominate.

// firstSubAgentID returns the agent id of the first sub-agent the session
// spawned, read from its sub_agent_start journal events (payload field sub_id).
// Throws when the session spawned none.
export function firstSubAgentID(store: Store, agentID: string): string {
  const evs = store.sessionEventsByAgent(agentID) ?? [];
  for (const ev of evs) {
    if (ev.type !== "sub_agent_start") {
      continue;
    }
    const p = payloadObj(ev.payload);
    const sub = p["sub_id"];
    if (typeof sub === "string" && sub !== "") {
      return sub;
    }
  }
  throw new Error(`session ${agentID} spawned no sub-agent`);
}
