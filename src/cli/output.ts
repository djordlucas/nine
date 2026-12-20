// Ported from internal/cli/output.go — the print* helpers that render daemon
// replies and store rows to the CLI's output stream.
//
// Node's util.format does NOT implement Go's width/flag padding ("%-12s" stays
// literal) or %q, so sprintf below is a small Go-fmt-compatible renderer for
// the verbs this package uses (%s %d %q %v %% with -/0 flags, width and
// precision). Every Fprintf/Fprintln in the cli package goes through it, which
// keeps the column alignment byte-identical to the Go binary. Go's fmt measures
// width in runes, so padding here counts runes too.
import type { Report } from "../context/index.js";
import type { SessionEvent } from "../memory/events.js";
import type { StatusInfo } from "../protocol/index.js";

// Writer is the Go io.Writer the CLI writes to. Node's process.stdout/stderr
// satisfy it, and so does any test double with a write() method (Go bytes.Buffer).
export interface Writer {
  write(chunk: string | Uint8Array): unknown;
}

// fmtV renders one value the way Go's %v does.
function fmtV(v: unknown): string {
  if (v instanceof Error) return v.message; // Go %v on an error prints its message
  return typeof v === "string" ? v : String(v);
}

const goVerb = /%([-+0 ]*)(\d+)?(?:\.(\d+))?([sdqvw%])/g;

// sprintf renders the Go fmt.Sprintf verbs the CLI uses. %q on a string is a
// double-quoted Go literal; JSON.stringify matches for the printable text this
// package quotes (the same approximation plugin/contract.ts's sprintf makes).
export function sprintf(format: string, ...args: unknown[]): string {
  let i = 0;
  return format.replace(goVerb, (_m, flags: string, widthStr: string | undefined, precStr: string | undefined, verb: string) => {
    if (verb === "%") return "%";
    const v = args[i++];
    let s: string;
    switch (verb) {
      case "q":
        s = JSON.stringify(typeof v === "string" ? v : fmtV(v));
        break;
      case "d":
        s = String(Number(v));
        break;
      case "v":
        s = fmtV(v);
        break;
      default: // "s"
        s = typeof v === "string" ? v : fmtV(v);
    }
    if (precStr !== undefined) {
      const p = Number(precStr);
      const r = [...s];
      if (r.length > p) s = r.slice(0, p).join("");
    }
    const width = widthStr === undefined ? 0 : Number(widthStr);
    const runes = [...s].length;
    if (runes < width) {
      const padChar = flags.includes("0") && !flags.includes("-") ? "0" : " ";
      const pad = padChar.repeat(width - runes);
      s = flags.includes("-") ? s + pad : pad + s;
    }
    return s;
  });
}

// fprintf is fmt.Fprintf.
export function fprintf(w: Writer, format: string, ...args: unknown[]): void {
  w.write(sprintf(format, ...args));
}

// fprintln is fmt.Fprintln: operands space-separated, %v-formatted, newline appended.
export function fprintln(w: Writer, ...args: unknown[]): void {
  w.write(args.map(fmtV).join(" ") + "\n");
}

// fprint is fmt.Fprint: spaces are added between operands only when neither
// adjacent operand is a string.
export function fprint(w: Writer, ...args: unknown[]): void {
  let s = "";
  for (let i = 0; i < args.length; i++) {
    if (i > 0 && typeof args[i - 1] !== "string" && typeof args[i] !== "string") s += " ";
    s += fmtV(args[i]);
  }
  w.write(s);
}

// rfc3339 renders d in Go's time.RFC3339 layout ("2006-01-02T15:04:05Z07:00"):
// second precision, "Z" for UTC. Date#toISOString is NOT it — it always
// carries milliseconds. Journal timestamps are written and parsed as UTC
// (memory/time.ts writeTime always emits "Z"), and Go's time.Parse of a "Z"
// string yields a UTC-location time, so Format(RFC3339) prints "Z" — hence
// the UTC getters here rather than the local ones.
export function rfc3339(d: Date): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`
  );
}

// clip shortens s to at most max characters, appending an ellipsis when it had
// to cut. It counts *runes*, not bytes.
//
// Byte slicing was the previous behavior and it corrupts output: a goal
// description or workflow name is free text a model or user wrote, so a cut at a
// fixed byte offset lands mid-rune for anything outside ASCII and emits invalid
// UTF-8, which a terminal renders as a replacement character.
//
// Note this still pads by rune count, not display width, so a table of
// full-width CJK text is aligned loosely. Fixing that needs a width table; this
// fixes the correctness half.
export function clip(s: string, max: number): string {
  if (max <= 0) return "";
  const r = [...s]; // runes (code points), like Go's []rune(s)
  if (r.length <= max) return s;
  if (max <= 3) return r.slice(0, max).join("");
  return r.slice(0, max - 3).join("") + "...";
}

// shortID cuts an identifier to at most max runes with no ellipsis, matching how
// ID columns have always rendered.
//
// It also cannot panic. `sa.ID[:8]` did: the id arrives from the daemon over the
// wire, and a short or empty one — a malformed reply, a truncated record — took
// the whole CLI down rather than printing a short id. Slicing a string by a
// fixed offset is only safe when something guarantees the length, and nothing
// here did.
export function shortID(s: string, max: number): string {
  const r = [...s];
  if (r.length <= max) return s;
  return r.slice(0, max).join("");
}

export function printGoals(w: Writer, raw: string): void {
  interface goalRow {
    id: string;
    description: string;
    status: string;
  }
  let result: { goals?: goalRow[] | null } = {};
  try {
    result = JSON.parse(raw) as { goals?: goalRow[] | null };
  } catch {
    // unmarshal error → same "no goals" path as Go
  }
  if (!result.goals || result.goals.length === 0) {
    fprintln(w, "no goals");
    return;
  }
  fprintf(w, "%-12s  %-10s  %s\n", "ID", "STATUS", "DESCRIPTION");
  fprintln(w, "-".repeat(60));
  for (const g of result.goals) {
    fprintf(w, "%-12s  %-10s  %s\n", shortID(g.id, 12), g.status, clip(g.description, 40));
  }
}

export function printNotifications(w: Writer, raw: string): void {
  interface notifRow {
    agent_id: string;
    message: string;
    seen: boolean;
    created_at: string;
  }
  let result: { notifications?: notifRow[] | null } = {};
  try {
    result = JSON.parse(raw) as { notifications?: notifRow[] | null };
  } catch {
    // unmarshal error → "no notifications"
  }
  if (!result.notifications || result.notifications.length === 0) {
    fprintln(w, "no notifications");
    return;
  }
  for (const n of result.notifications) {
    let from = n.agent_id;
    if (from === "") from = "nine";
    fprintf(w, "[%s] %s\n  %s\n", n.created_at, from, n.message);
  }
}

// printReflections renders a session's reflection turns from its journal.
//
// A reflection is a turn like any other, so the record is `turn_end` and its
// result is the reflection's text. Turns that produced nothing, or ended in an
// error, are skipped — those were never recorded under the old table either.
export function printReflections(w: Writer, agentID: string, events: SessionEvent[] | null): void {
  interface turnEndWire {
    result?: string;
    error?: string;
  }
  let shown = 0;
  for (const e of events ?? []) {
    if (e.type !== "turn_end") continue;
    // e.payload is the parsed JSON value (Go json.RawMessage); a non-object
    // payload is an unmarshal error and the event is skipped, as in Go.
    if (typeof e.payload !== "object" || e.payload === null || Array.isArray(e.payload)) continue;
    const p = e.payload as turnEndWire;
    if ((p.error ?? "") !== "" || (p.result ?? "") === "") continue;
    if (shown > 0) fprintln(w);
    // Events read back from the journal always have ts (see events.ts).
    fprintf(w, "[%s]\n", rfc3339(e.ts!));
    fprintln(w, p.result);
    shown++;
  }
  if (shown === 0) {
    fprintf(w, "no reflections for %s\n", agentID);
  }
}

export function printWorkflows(w: Writer, raw: string): void {
  interface stepRow {
    id: string;
    label: string;
    status: string;
  }
  interface wfRow {
    id: string;
    name: string;
    status: string;
    created_at: string;
    steps?: stepRow[] | null;
  }
  let result: { workflows?: wfRow[] | null } = {};
  try {
    result = JSON.parse(raw) as { workflows?: wfRow[] | null };
  } catch {
    // unmarshal error → "no workflows"
  }
  if (!result.workflows || result.workflows.length === 0) {
    fprintln(w, "no workflows");
    return;
  }
  for (let i = 0; i < result.workflows.length; i++) {
    const wf = result.workflows[i]!;
    if (i > 0) fprintln(w);
    fprintf(w, "%-12s  [%s]  %s\n", shortID(wf.id, 12), wf.status, clip(wf.name, 40));
    for (const s of wf.steps ?? []) {
      fprintf(w, "  [%-7s] %s: %s\n", s.status, s.id, clip(s.label, 52));
    }
  }
}

export function printStatus(w: Writer, info: StatusInfo): void {
  fprintf(w, "Uptime:   %s\n", info.uptime);
  if (info.llm_queue) {
    const q = info.llm_queue;
    fprintf(w, "LLM queue: %d inflight, %d waiting  (max %d concurrent)\n", q.inflight, q.pending, q.max_concurrent);
  }
  fprintf(w, "Agents:   %d active\n", info.agents.length);
  for (const a of info.agents) {
    const short = shortID(a.id, 8);
    const role = a.role === undefined || a.role === "" ? "-" : a.role;
    fprintf(w, "          %-32s  %-8s  %s\n", a.name ?? "", short, role);
  }
  if (info.sub_agents && info.sub_agents.length > 0) {
    fprintf(w, "Sub-agents: %d running\n", info.sub_agents.length);
    for (const sa of info.sub_agents) {
      const role = sa.role === undefined || sa.role === "" ? "-" : sa.role;
      fprintf(w, "          %-8s  %-12s  %s\n", shortID(sa.id, 8), role, clip(sa.description, 40));
    }
  }
  info.plugins.sort(); // sort.Strings mutates in place, same as Go
  if (info.plugins.length === 0) {
    fprintln(w, "Plugins:  none");
  } else {
    fprintf(w, "Plugins:  %s\n", info.plugins.join(", "));
  }
}

// printContextReport renders a session's assembled-context breakdown: a
// per-priority token table, budget totals, and (in verbose mode) the full
// assembled system prompt and message list.
export function printContextReport(w: Writer, rep: Report, verbose: boolean): void {
  // Go integer division truncates; Math.trunc keeps pct identical.
  const pct = rep.budget > 0 ? Math.trunc((rep.used * 100) / rep.budget) : 0;
  fprintf(w, "Context: %d / %d tokens used (%d%%)\n\n", rep.used, rep.budget, pct);
  fprintf(w, "  %-13s %-4s %8s  %-5s  %s\n", "SECTION", "PRI", "TOKENS", "IN", "DETAIL");
  for (const s of rep.sections) {
    const inn = s.included ? "yes" : "no";
    fprintf(w, "  %-13s %-4s %8d  %-5s  %s\n", s.name, s.priority, s.tokens, inn, s.detail);
  }
  fprintf(w, "\n  %-13s %-4s %8d\n", "TOTAL used", "", rep.used);

  const messages = rep.messages ?? []; // Go nil slice marshals to null; len(nil) == 0
  if (!verbose) {
    fprintf(w, "\n(%d messages assembled; run with --verbose to dump the full prompt)\n", messages.length);
    return;
  }

  fprintln(w, "\n─── system prompt ───");
  fprintln(w, rep.system);
  fprintf(w, "\n─── messages (%d) ───\n", messages.length);
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    fprintf(w, "[%d] %s", i, m.Role);
    if (m.ToolCalls && m.ToolCalls.length > 0) {
      const names = m.ToolCalls.map((tc) => tc.Name);
      fprintf(w, " (tool_calls: %s)", names.join(", "));
    }
    if (m.ToolResults && m.ToolResults.length > 0) {
      fprintf(w, " (tool_results: %d)", m.ToolResults.length);
    }
    fprintln(w);
    if (m.Text !== "") {
      fprintf(w, "    %s\n", m.Text.replaceAll("\n", "\n    "));
    }
  }
}
