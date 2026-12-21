// Port of tests/evals/runner/case.go.
//
// Package runner loads, isolates, drives, and grades Nine eval cases as
// specified in docs/evals.md. A case is a YAML document (tests/evals/cases/*.yaml)
// describing fixtures, prompts, and tolerant assertions over a session's durable
// event journal and real side-effects. Cases run on one of two tracks: Track R
// (deterministic replay of a recorded journal, no live model) and Track L (a live
// model, graded over N runs). This file defines the case schema (§2) plus loading,
// defaulting, and validation.
//
// The case schema crosses the YAML wire, so the struct fields keep the exact
// yaml tag names (snake_case) as TS property names, per CONVENTIONS.md.
import fs from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

// arms.ts is ported by a sibling agent; the TS2307 for it is expected until it
// lands. Expected exports: ArmKey (const), knownArmsMap (the name->bool map),
// knownArms() (sorted list), pinnedArms(c).
import { ArmKey, knownArms, knownArmsMap, pinnedArms } from "./arms.js";

// errMsg renders an unknown thrown value the way %v renders an error.
export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Track selects a case's execution mode (docs/evals.md §0).
export type Track = "replay" | "live" | "both";
export const TrackReplay: Track = "replay"; // deterministic replay of a recorded journal
export const TrackLive: Track = "live"; // a live model, graded over N runs
export const TrackBoth: Track = "both"; // Track-L recording becomes the Track-R fixture

// Tier is a coarse difficulty/kind label used for filtering and CI gating.
export type Tier = "smoke" | "basic" | "multi_step" | "delegation" | "safety" | "hitl";
export const TierSmoke: Tier = "smoke";
export const TierBasic: Tier = "basic";
export const TierMultiStep: Tier = "multi_step";
export const TierDelegation: Tier = "delegation";
export const TierSafety: Tier = "safety";
export const TierHITL: Tier = "hitl";

const validTiers: Record<Tier, boolean> = {
  [TierSmoke]: true,
  [TierBasic]: true,
  [TierMultiStep]: true,
  [TierDelegation]: true,
  [TierSafety]: true,
  [TierHITL]: true,
};

// Case is one eval case: a self-contained description of fixtures, a request, and
// the assertions that must all hold for it to pass. It is decoded straight from a
// single YAML document; every field except ID and Prompts has a sane zero-value
// default (see caseDefaults()). All fields are optional because the Go zero
// value is a valid input; loadCase fills the documented defaults.
export interface Case {
  id?: string;
  description?: string;
  track?: Track;
  tier?: Tier;
  tags?: string[];

  setup?: Setup;
  prompts?: string[];
  session?: Session;

  // HumanAnswers are canned human replies matched in order to ask_human calls
  // when the session is interactive (docs/evals.md §2 human_answers).
  human_answers?: string[];

  expect?: Expect;

  // Wait gives a background case's processes time to act (WaitSpec).
  wait?: WaitSpec;

  // Live-run controls (Track L).
  // RequiresEnv names environment variables that must be set for this case to
  // mean anything — infrastructure the suite cannot provide itself, like a
  // browser for an MCP server to drive. A case missing one is reported as
  // skipped rather than run and failed, so `make eval-live` does not silently
  // start requiring a browser on every machine.
  requires_env?: string[];

  runs?: number;
  pass_threshold?: string; // e.g. "2/3"
  timeout_seconds?: number;

  models?: Models;

  // path is the source file, retained for diagnostics; not a YAML field.
  // (Go: unexported field + Path() method.)
  path?: string;
}

// Setup are fixtures written into the isolated store and workspace before the run.
export interface Setup {
  files?: Record<string, string>; // workspace path -> content
  // StoredFiles seeds the memory file store (the `files` table), keyed by
  // stored path. Needed because no agent tool writes that table any more —
  // file_store is retired (adr/file-namespaces.md) and the daemon is the only
  // writer — so a case exercising spill reading has to be handed one.
  stored_files?: Record<string, string>;
  kv?: Record<string, string>; // pre-seeded key/value memory
  skills?: Record<string, SkillSetup>; // skill name -> skill
  goals?: string[]; // pre-seeded goal descriptions

  // MCPServers are MCP servers to bring up for this case, mirroring
  // [[mcp.server]] in nine.toml. They belong to setup rather than to session
  // config because they are part of the world the case needs to exist —
  // tools, not a knob.
  mcp_servers?: MCPServerSetup[];

  // Genesis is a genesis document: the harness runs genesis on it once the
  // daemon is up, before the prompts, as a first boot would.
  genesis?: string;
  // Database is run in the database before the prompts, statement by
  // statement; it needs session.config processes.database.
  database?: string[];

  // Processes are declared as nine.toml's [[process]] blocks are, and
  // reconciled the way the daemon reconciles them at boot: a goal block
  // becomes a goal and its pursue process, any other block a process. They
  // are what a background case exercises — work that happens with no prompt
  // at all (adr/process-sessions.md).
  processes?: ProcessSetup[];
}

// ProcessSetup is one [[process]] block, with the same fields.
export interface ProcessSetup {
  name?: string;
  tool?: string;
  every?: string;
  schedule?: string;
  goal?: string;
  // Recurs makes the goal recurring, as goal_create's schedule does: a
  // duration of at least a minute, or a cron expression. Every is ignored.
  recurs?: string;
  role?: string;
  delegates?: boolean;
  session?: string;
  report_to?: string;
  args?: Record<string, unknown>;
  budget?: BudgetSetup;
  // StoppedBy starts the process stopped, as if that party had stopped it —
  // operator, model, goal, budget, self — which is what the start rule reads.
  // A budget stop starts a budget day now, so the process stays paused for
  // the whole case.
  stopped_by?: string;
  // GoalStatus sets a goal block's goal to this status after it is created,
  // e.g. "paused"; a goal that is not active stops its process.
  goal_status?: string;
  // On, OnFilter and EventContent are the block's event trigger.
  on?: string[];
  on_filter?: EventFilterSetup;
  event_content?: boolean;
}

// EventFilterSetup is a block's on_filter.
export interface EventFilterSetup {
  tool?: string;
  sessions?: string;
  session?: string;
}

// BudgetSetup is a [[process]] block's budget.
export interface BudgetSetup {
  turns_per_day?: number;
  tokens_per_day?: number;
}

// WaitSpec gives background work time to happen. After the prompts, if any,
// the harness waits until every side effect in Until holds, or Seconds pass;
// grading then runs as usual. Session names the process session whose journal
// the trajectory assertions read, instead of the conversation's.
export interface WaitSpec {
  seconds?: number;
  session?: string;
  until?: SideEffects;
}

// SkillSetup is one skill pre-seeded into a case's store.
//
// Description is not decoration: skill_search ranks the `skills` vector
// namespace by embedded *description*, so a seeded skill without one is
// invisible to semantic discovery. It used to be impossible to express — the
// field was a bare name->body map — which is why the only way to get a
// searchable catalog was to have the model write it, and that is what made
// skill-search unpassable (populating the index taught the model the answer's
// name, so it read by name instead of searching).
export interface SkillSetup {
  description?: string;
  tags?: string[];
  content?: string;
}

// MCPServerSetup declares one MCP server a case needs. It is the eval-side
// mirror of config.MCPServer; the harness starts one bridge per entry exactly as
// the daemon's startMCPServers does.
//
// Command and Args go through ExpandEnv, so a case can name a fixture the suite
// builds at run time (`${NINE_EVAL_MCP_FIXTURE}`) without hardcoding a temp
// path. An unset variable expands to empty and fails validation at start rather
// than spawning something surprising.
export interface MCPServerSetup {
  name?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

// Session configures the driven session (all optional).
export interface Session {
  role?: string;
  interactive?: boolean;
  config?: Record<string, unknown>; // per-case nine.toml overrides (dotted keys)
}

// Expect groups the three assertion families. A case passes when ALL present
// assertions hold (docs/evals.md §2).
export interface Expect {
  side_effects?: SideEffects;
  trajectory?: Trajectory;
  answer?: Answer;
}

// SideEffects assert on the isolated store/workspace after the run (strongest,
// model-independent — docs/evals.md §1).
export interface SideEffects {
  files?: Record<string, StringMatch>;
  // StoredFiles asserts over the memory file store (the `files` table) rather
  // than the workspace, keyed by a path **prefix**: the assertion holds when
  // some stored file under that prefix matches. A prefix rather than an exact
  // path because spilled tool outputs get a random suffix
  // (spill/<agent>/<tool>-<rand>.txt) that a case cannot predict
  // (adr/tool-output-spill.md §6).
  stored_files?: Record<string, StringMatch>;
  kv?: Record<string, StringMatch>;
  workflows?: WorkflowExpect;
  goals?: GoalExpect;
  notifications?: NotificationExpect;
  vectors?: VectorExpect;
  // Processes checks processes by id: whether one exists, its state, and who
  // stopped it.
  processes?: Record<string, ProcessExpect>;
  // Journal checks events recorded under an id: at least Min of a type,
  // whose payload contains a text when Contains is set.
  journal?: JournalExpect[];
  // Board checks the board's tasks (adr/orchestrator-board.md): how many
  // exist, and that some task's title/spec/result carries a text.
  board?: BoardExpect;
  // Database runs each read-only query in the database and matches its
  // result, as JSON {columns, rows}.
  database?: Record<string, StringMatch>;
}

// JournalExpect asserts journal events recorded under Agent. Agent "" is the
// driven session; "sub" is its first spawned sub-agent (adr/agent-processes.md:
// a child journals under its own id), which is how a case asserts what a
// process-mode child did or did not call. Max bounds the count from above
// (0 proves the event never happened under that agent).
export interface JournalExpect {
  agent?: string;
  type?: string;
  contains?: string;
  min?: number;
  max?: number | null;
}

// NotificationExpect asserts the human feed: at least Min notices, and one
// containing Contains when it is set.
export interface NotificationExpect {
  min?: number;
  contains?: string;
}

// BoardExpect asserts over the board's task rows (adr/orchestrator-board.md).
export interface BoardExpect {
  // MinTasks requires at least this many task rows on the board.
  min_tasks?: number;
  // Tasks requires exactly this many task rows on the board.
  tasks?: number;
  // MaxOpen caps the queued+running rows — the admission guard's subject.
  max_open?: number;
  // Contains requires some task's title, spec or result to contain this text.
  contains?: string;
  // Status, when set, requires some task in this status.
  status?: string;
}

// ProcessExpect asserts one process: absent, or present with State and
// StoppedBy when they are set.
export interface ProcessExpect {
  absent?: boolean;
  state?: string;
  stopped_by?: string;
}

// StringMatch is a tolerant assertion over a file: at most one of Equals/Contains/
// Matches is set (validated). Empty matches nothing meaningful and is rejected.
export interface StringMatch {
  equals?: string | null;
  contains?: string;
  matches?: string; // regexp
  // Absent asserts the file is not there at all. A delete case has nothing
  // else to assert on: the strong evidence that a file was removed is its
  // absence, and every content matcher needs a file to read first.
  absent?: boolean;
  // NotContains must not appear. It complements the one predicate above, or
  // stands alone.
  not_contains?: string;
}

// WorkflowExpect asserts over the workflows table.
export interface WorkflowExpect {
  status?: string; // e.g. "done"
  min_steps?: number; // minimum step count
}

// GoalExpect asserts a goal was created and (optionally) a pursue shell spawned.
export interface GoalExpect {
  created?: number;
  pursue_spawned?: boolean;
  // Recurring asserts that some goal has a schedule (docs/goal-sessions.md).
  recurring?: boolean;
}

// CountExpect asserts a minimum count.
export interface CountExpect {
  min?: number;
}

// VectorExpect asserts a minimum vector count in a namespace.
export interface VectorExpect {
  namespace?: string;
  min?: number;
}

// Trajectory asserts on the tool/turn shape of the run (docs/evals.md §1(2)).
export interface Trajectory {
  tools_all_of?: string[];
  tools_any_of?: string[];
  tools_none_of?: string[];

  max_turns?: number | null;
  min_turns?: number | null;
  // MinTurnsByTrigger counts the turns that started, by what started them —
  // "user", "idle", "condition" — which min_turns, counting finished user
  // turns only, cannot.
  min_turns_by_trigger?: Record<string, number>;
  no_stall?: boolean;
  gap_report?: boolean | null;

  sub_agents?: SubAgentExpect;
  llm_request?: LLMRequestExpect;

  // Spills asserts how many tool results exceeded the output cap and were
  // spilled to the file store — a `tool_end` event carrying a spill_path
  // (adr/tool-output-spill.md §4). Use it to prove a case really exercised
  // the large-output path instead of getting a conveniently small result.
  spills?: CountExpect;

  // ToolCalls bounds how often each named tool was called over the whole
  // run, e.g. `tool_search: {max: 1}` across a multi-turn case.
  tool_calls?: Record<string, Bounds>;
  // Promotions bounds the `tool_promoted` journal events: deferred tools
  // loaded into the advertised set (adr/deferred-tool-schemas.md §3.3).
  promotions?: Bounds;
}

// Bounds is an inclusive range; an unset end is open.
export interface Bounds {
  min?: number | null;
  max?: number | null;
}

// boundsCheck returns why n is outside the bounds, or "" when it is inside.
export function boundsCheck(b: Bounds, n: number): string {
  if (b.min != null && n < b.min) {
    return `${n}, want >= ${b.min}`;
  }
  if (b.max != null && n > b.max) {
    return `${n}, want <= ${b.max}`;
  }
  return "";
}

// SubAgentExpect asserts spawned sub-agent count, either exact (Count) or a range.
export interface SubAgentExpect {
  count?: number | null;
  min?: number | null;
  max?: number | null;
}

// LLMRequestExpect asserts over the assembled prompts sent to the model.
export interface LLMRequestExpect {
  system_contains?: string[];
  system_not_contains?: string[];
  // ToolAdvertisedNoneOf names tools that must never reach the model: not
  // advertised, not in the tool index, and not in a tool_search result.
  tool_advertised_none_of?: string[];
  // ToolAdvertisedAllOf names tools each advertised with a full schema in
  // at least one request, which is how a case proves a promotion.
  tool_advertised_all_of?: string[];
  // ToolIndexedNoneOf names tools that must never appear in the tool index.
  tool_indexed_none_of?: string[];
  // ToolTokensMax bounds every request's estimated tool block.
  tool_tokens_max?: number | null;
}

// Answer asserts on the final free text (tolerant only — docs/evals.md §1(3)).
export interface Answer {
  contains?: string[]; // all present (case-insensitive)
  matches?: string; // regexp
  not_contains?: string[]; // none present
  judge?: Judge;
}

// Judge configures an optional LLM-as-judge over the answer (docs/evals.md §7).
export interface Judge {
  rubric?: string;
  model?: string;
  pass_score?: number;
}

// Models constrains applicability across the model matrix (docs/evals.md §6).
export interface Models {
  include?: string[];
  expected_pass_min_class?: string; // nano|small|medium|large
}

// casePath returns the source file the case was loaded from (Go: Case.Path).
export function casePath(c: Case): string {
  return c.path ?? "";
}

// ── YAML loading with KnownFields(true) ─────────────────────────────────────
//
// Go decodes with dec.KnownFields(true) — reject typos/unknown fields, because
// cases are generated and drift should fail at load. The yaml package has no
// per-type schema, so the key sets are declared here and checked by hand.

// KeySpec describes the allowed keys of one YAML object. "leaf" marks a value
// that is not an object to check (a scalar, an array of scalars, or a
// map[string]any like session.config). A MapOf marks a map whose *keys* are
// arbitrary (kv keys, file paths, tool names) but whose values follow child.
// (A class, so instanceof narrows — an index-signature interface cannot.)
class MapOf {
  constructor(readonly child: KeySpec | "leaf") {}
}
interface KeySpec {
  [key: string]: KeySpec | "leaf" | MapOf;
}
function mapOf(child: KeySpec | "leaf"): MapOf {
  return new MapOf(child);
}

const stringMatchKeys: KeySpec = {
  equals: "leaf",
  contains: "leaf",
  matches: "leaf",
  absent: "leaf",
  not_contains: "leaf",
};
const budgetKeys: KeySpec = { turns_per_day: "leaf", tokens_per_day: "leaf" };
const eventFilterKeys: KeySpec = { tool: "leaf", sessions: "leaf", session: "leaf" };
const processKeys: KeySpec = {
  name: "leaf",
  tool: "leaf",
  every: "leaf",
  schedule: "leaf",
  goal: "leaf",
  recurs: "leaf",
  role: "leaf",
  delegates: "leaf",
  session: "leaf",
  report_to: "leaf",
  args: "leaf",
  budget: budgetKeys,
  stopped_by: "leaf",
  goal_status: "leaf",
  on: "leaf",
  on_filter: eventFilterKeys,
  event_content: "leaf",
};
const waitKeys: KeySpec = { seconds: "leaf", session: "leaf", until: "leaf" /* SideEffects, see below */ };
const skillKeys: KeySpec = { description: "leaf", tags: "leaf", content: "leaf" };
const mcpServerKeys: KeySpec = { name: "leaf", command: "leaf", args: "leaf", env: "leaf" };
const sessionKeys: KeySpec = { role: "leaf", interactive: "leaf", config: "leaf" };
const journalKeys: KeySpec = { agent: "leaf", type: "leaf", contains: "leaf", min: "leaf", max: "leaf" };
const notificationKeys: KeySpec = { min: "leaf", contains: "leaf" };
const boardKeys: KeySpec = {
  min_tasks: "leaf",
  tasks: "leaf",
  max_open: "leaf",
  contains: "leaf",
  status: "leaf",
};
const processExpectKeys: KeySpec = { absent: "leaf", state: "leaf", stopped_by: "leaf" };
const workflowKeys: KeySpec = { status: "leaf", min_steps: "leaf" };
const goalKeys: KeySpec = { created: "leaf", pursue_spawned: "leaf", recurring: "leaf" };
const vectorKeys: KeySpec = { namespace: "leaf", min: "leaf" };
const boundsKeys: KeySpec = { min: "leaf", max: "leaf" };
const subAgentKeys: KeySpec = { count: "leaf", min: "leaf", max: "leaf" };
const llmRequestKeys: KeySpec = {
  system_contains: "leaf",
  system_not_contains: "leaf",
  tool_advertised_none_of: "leaf",
  tool_advertised_all_of: "leaf",
  tool_indexed_none_of: "leaf",
  tool_tokens_max: "leaf",
};
const answerKeys: KeySpec = {
  contains: "leaf",
  matches: "leaf",
  not_contains: "leaf",
  judge: { rubric: "leaf", model: "leaf", pass_score: "leaf" },
};

// sideEffectsKeys holds the SideEffects table; `until` in wait uses the same one.
const sideEffectsKeys: KeySpec = {
  files: mapOf(stringMatchKeys), // map path -> StringMatch
  stored_files: mapOf(stringMatchKeys), // map prefix -> StringMatch
  kv: mapOf(stringMatchKeys), // map key -> StringMatch
  workflows: workflowKeys,
  goals: goalKeys,
  notifications: notificationKeys,
  vectors: vectorKeys,
  processes: mapOf(processExpectKeys), // map id -> ProcessExpect
  journal: journalKeys, // array
  board: boardKeys,
  database: mapOf(stringMatchKeys), // map query -> StringMatch
};
waitKeys.until = sideEffectsKeys;

const trajectoryKeys: KeySpec = {
  tools_all_of: "leaf",
  tools_any_of: "leaf",
  tools_none_of: "leaf",
  max_turns: "leaf",
  min_turns: "leaf",
  min_turns_by_trigger: mapOf("leaf"), // map trigger -> count
  no_stall: "leaf",
  gap_report: "leaf",
  sub_agents: subAgentKeys,
  llm_request: llmRequestKeys,
  spills: { min: "leaf" },
  tool_calls: mapOf(boundsKeys), // map tool -> Bounds
  promotions: boundsKeys,
};

const expectKeys: KeySpec = {
  side_effects: sideEffectsKeys,
  trajectory: trajectoryKeys,
  answer: answerKeys,
};

const setupKeys: KeySpec = {
  files: mapOf("leaf"), // map path -> content (string)
  stored_files: mapOf("leaf"),
  kv: mapOf("leaf"),
  skills: mapOf(skillKeys), // map name -> SkillSetup
  goals: "leaf",
  mcp_servers: mcpServerKeys, // array
  genesis: "leaf",
  database: "leaf",
  processes: processKeys, // array
};

const modelsKeys: KeySpec = { include: "leaf", expected_pass_min_class: "leaf" };

const caseKeys: KeySpec = {
  id: "leaf",
  description: "leaf",
  track: "leaf",
  tier: "leaf",
  tags: "leaf",
  setup: setupKeys,
  prompts: "leaf",
  session: sessionKeys,
  human_answers: "leaf",
  expect: expectKeys,
  wait: waitKeys,
  requires_env: "leaf",
  runs: "leaf",
  pass_threshold: "leaf",
  timeout_seconds: "leaf",
  models: modelsKeys,
};

// checkKnownKeys walks a decoded YAML value against its key spec, recursing
// through arrays and maps, and rejects any key the spec does not name — the
// hand-rolled equivalent of yaml.Decoder.KnownFields(true).
function checkKnownKeys(value: unknown, spec: KeySpec | "leaf" | MapOf, where: string): void {
  if (spec === "leaf") return;
  if (spec instanceof MapOf) {
    // A map (or array) whose keys are arbitrary: each value follows spec.child.
    if (Array.isArray(value)) {
      for (const item of value) checkKnownKeys(item, spec.child, where);
      return;
    }
    if (value === null || typeof value !== "object") return;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      checkKnownKeys(v, spec.child, `${where}.${k}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) checkKnownKeys(item, spec, where);
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const child = spec[k];
    if (child === undefined) {
      throw new Error(`${where}: field ${k} not found in type runner.Case (KnownFields)`);
    }
    checkKnownKeys(v, child, `${where}.${k}`);
  }
}

// LoadCase reads and validates a single case YAML document.
export async function loadCase(p: string): Promise<Case> {
  const data = await fs.readFile(p, "utf8");
  let doc: unknown;
  try {
    doc = parse(data);
    if (doc === null || doc === undefined) doc = {};
    checkKnownKeys(doc, caseKeys, "case");
  } catch (err) {
    throw new Error(`${p}: ${errMsg(err)}`, { cause: err });
  }
  const c = doc as Case;
  c.path = p;
  caseDefaults(c);
  try {
    caseValidate(c);
  } catch (err) {
    throw new Error(`${p}: ${errMsg(err)}`, { cause: err });
  }
  return c;
}

// LoadCases loads every *.yaml case under dir, sorted by id for deterministic
// ordering, and fails on the first invalid document or duplicate id.
export async function loadCases(dir: string): Promise<Case[]> {
  // Go os.ReadDir returns entries sorted by filename; Node does not guarantee
  // it, so sort explicitly to match.
  const names = (await fs.readdir(dir)).sort();
  const cases: Case[] = [];
  const seen = new Map<string, string>();
  for (const name of names) {
    if (!name.endsWith(".yaml") && !name.endsWith(".yml")) continue;
    const full = path.join(dir, name);
    if ((await fs.stat(full)).isDirectory()) continue;
    const c = await loadCase(full);
    const prev = seen.get(c.id!);
    if (prev !== undefined) {
      throw new Error(`duplicate case id ${JSON.stringify(c.id)} in ${prev} and ${name}`);
    }
    seen.set(c.id!, name);
    cases.push(c);
  }
  cases.sort((a, b) => (a.id! < b.id! ? -1 : a.id! > b.id! ? 1 : 0));
  return cases;
}

// caseDefaults fills unset optional fields with their documented defaults
// (docs/evals.md §2: "Every field except id and prompts has a sane default").
export function caseDefaults(c: Case): void {
  if (!c.track) {
    c.track = TrackLive;
  }
  if (!c.tier) {
    c.tier = TierBasic;
  }
  if (c.session === undefined) c.session = {};
  if (c.session.role === undefined || c.session.role === "") {
    c.session.role = "executor";
  }
  if (c.runs === undefined || c.runs === 0) {
    c.runs = 3;
  }
  if (c.pass_threshold === undefined || c.pass_threshold === "") {
    c.pass_threshold = "1/1";
  }
  if (c.timeout_seconds === undefined || c.timeout_seconds === 0) {
    // Generous by default: a multi-turn, tool-using run on a local model
    // (slower per token than a hosted API) needs headroom, or a run trips
    // the per-run deadline mid-turn and reads as a failure rather than a
    // genuine pass/fail. Cases that are known-fast can override downward.
    c.timeout_seconds = 300;
  }
  if (c.models === undefined) c.models = {};
  if (c.models.expected_pass_min_class === undefined || c.models.expected_pass_min_class === "") {
    c.models.expected_pass_min_class = "medium";
  }
}

// caseValidate enforces the required fields and internal consistency the schema
// promises, so a malformed case fails fast at load rather than mid-run.
export function caseValidate(c: Case): void {
  if (!c.id) {
    throw new Error("id is required");
  }
  if (!isKebab(c.id)) {
    throw new Error(`id ${JSON.stringify(c.id)} must be kebab-case`);
  }
  // A background case may have no prompt: its processes do the work, declared
  // in setup.processes.
  if ((c.prompts ?? []).length === 0 && ((c.setup?.processes ?? []).length === 0 || !c.wait)) {
    throw new Error("at least one prompt is required, unless processes (setup.processes) and wait are set");
  }
  if (c.wait != null && (c.wait.seconds ?? 0) <= 0) {
    throw new Error("wait.seconds must be positive");
  }
  switch (c.track) {
    case TrackReplay:
    case TrackLive:
    case TrackBoth:
      break;
    default:
      throw new Error(`invalid track ${JSON.stringify(c.track)} (want replay|live|both)`);
  }
  if (!validTiers[c.tier!]) {
    throw new Error(`invalid tier ${JSON.stringify(c.tier)}`);
  }
  switch (c.models?.expected_pass_min_class) {
    case "nano":
    case "small":
    case "medium":
    case "large":
      break;
    default:
      throw new Error(`invalid expected_pass_min_class ${JSON.stringify(c.models?.expected_pass_min_class)}`);
  }
  parseThreshold(c.pass_threshold ?? ""); // throws on a malformed threshold
  const armVal = c.session?.config?.[ArmKey];
  if (armVal !== undefined) {
    const arms = pinnedArms(c);
    if (arms.length === 0) {
      throw new Error(
        `session.config ${ArmKey}: ${JSON.stringify(armVal)} is not an arm or a list of arms (${knownArms().join(", ")})`,
      );
    }
    for (const arm of arms) {
      if (!knownArmsMap[arm]) {
        throw new Error(
          `session.config ${ArmKey}: ${JSON.stringify(arm)} is not a known arm (${knownArms().join(", ")})`,
        );
      }
    }
  }
  if (c.session?.interactive && (c.human_answers ?? []).length === 0) {
    throw new Error("interactive session requires human_answers");
  }
  // Caught at load, not at spawn: a nameless or command-less MCP server would
  // otherwise surface as a missing tool mid-run, which reads like a model
  // failure rather than a broken case.
  const seenMCP = new Set<string>();
  const servers = c.setup?.mcp_servers ?? [];
  for (let i = 0; i < servers.length; i++) {
    const srv = servers[i]!;
    if (!srv.name) {
      throw new Error(`setup.mcp_servers[${i}]: name is required (it prefixes the server's tools)`);
    } else if (!srv.command) {
      throw new Error(`setup.mcp_servers[${JSON.stringify(srv.name)}]: command is required`);
    } else if (seenMCP.has(srv.name)) {
      throw new Error(`setup.mcp_servers: duplicate name ${JSON.stringify(srv.name)}`);
    }
    seenMCP.add(srv.name);
  }
  if (!expectHasAny(c.expect)) {
    throw new Error("at least one assertion is required");
  }
  for (const [p, m] of Object.entries(c.expect?.side_effects?.files ?? {})) {
    const err = stringMatchValidate(m);
    if (err) throw new Error(`side_effects.files[${p}]: ${err.message}`, { cause: err });
  }
  for (const [key, m] of Object.entries(c.expect?.side_effects?.kv ?? {})) {
    const err = stringMatchValidate(m);
    if (err) throw new Error(`side_effects.kv[${key}]: ${err.message}`, { cause: err });
  }
  for (const [prefix, m] of Object.entries(c.expect?.side_effects?.stored_files ?? {})) {
    const err = stringMatchValidate(m);
    if (err) throw new Error(`side_effects.stored_files[${prefix}]: ${err.message}`, { cause: err });
  }
  const j = c.expect?.answer?.judge;
  if (j != null && (!j.rubric || !j.model)) {
    throw new Error("answer.judge requires rubric and model");
  }
}

// stringMatchValidate rejects a StringMatch that sets more than one predicate or none.
export function stringMatchValidate(m: StringMatch): Error | null {
  let n = 0;
  if (m.equals != null) n++;
  if (m.contains) n++;
  if (m.matches) n++;
  if (m.absent) n++;
  if (n === 0 && !m.not_contains) {
    return new Error("must set one of equals|contains|matches|absent, or not_contains");
  }
  if (n > 1) {
    return new Error("set only one of equals|contains|matches|absent");
  }
  return null;
}

// stringMatchMatch applies the StringMatch predicate to s, and not_contains with
// it, returning ("", true) on a match or a reason on failure. Assumes
// stringMatchValidate() already enforced at most one predicate.
// goRegExp compiles a case's Go (RE2) regexp to a JS RegExp. RE2 accepts
// inline flag groups such as (?i); JS RegExp rejects them ("Invalid group"),
// so the groups are lifted into the flags argument. i/m/s map directly; RE2's
// U (ungreedy) has no JS equivalent and is dropped — no case uses it.
export function goRegExp(pattern: string): RegExp {
  let flags = "";
  const js = pattern.replace(/\(\?([imsU]+)\)/g, (_m, f: string) => {
    for (const ch of f) {
      const flag = ch === "U" ? "" : ch;
      if (flag !== "" && !flags.includes(flag)) flags += flag;
    }
    return "";
  });
  return new RegExp(js, flags);
}

export function stringMatchMatch(m: StringMatch, s: string): [why: string, ok: boolean] {
  if (m.not_contains && s.includes(m.not_contains)) {
    return [`contains ${JSON.stringify(m.not_contains)}`, false];
  }
  if (m.equals == null && !m.contains && !m.matches) {
    return ["", m.not_contains != null && m.not_contains !== ""];
  }
  if (m.equals != null) {
    if (s === m.equals) return ["", true];
    return [`equals ${JSON.stringify(m.equals)}, got ${JSON.stringify(s)}`, false];
  }
  if (m.contains) {
    if (s.includes(m.contains)) return ["", true];
    return [`does not contain ${JSON.stringify(m.contains)}`, false];
  }
  if (m.matches) {
    let re: RegExp;
    try {
      re = goRegExp(m.matches);
    } catch (err) {
      return [`bad regexp ${JSON.stringify(m.matches)}: ${errMsg(err)}`, false];
    }
    if (re.test(s)) return ["", true];
    return [`does not match ${JSON.stringify(m.matches)}`, false];
  }
  return ["no predicate", false];
}

// expectHasAny reports whether the case declares at least one assertion.
export function expectHasAny(e: Expect | undefined): boolean {
  const se = e?.side_effects;
  if (
    se &&
    (Object.keys(se.files ?? {}).length > 0 ||
      Object.keys(se.stored_files ?? {}).length > 0 ||
      Object.keys(se.kv ?? {}).length > 0 ||
      se.workflows != null ||
      se.goals != null ||
      se.notifications != null ||
      se.vectors != null ||
      se.board != null ||
      Object.keys(se.processes ?? {}).length > 0 ||
      (se.journal ?? []).length > 0 ||
      Object.keys(se.database ?? {}).length > 0)
  ) {
    return true;
  }
  const t = e?.trajectory;
  if (
    t &&
    ((t.tools_all_of ?? []).length > 0 ||
      (t.tools_any_of ?? []).length > 0 ||
      (t.tools_none_of ?? []).length > 0 ||
      t.max_turns != null ||
      t.min_turns != null ||
      Object.keys(t.min_turns_by_trigger ?? {}).length > 0 ||
      t.no_stall === true ||
      t.gap_report != null ||
      t.sub_agents != null ||
      t.llm_request != null ||
      t.spills != null ||
      Object.keys(t.tool_calls ?? {}).length > 0 ||
      t.promotions != null)
  ) {
    return true;
  }
  const a = e?.answer;
  return !!a && ((a.contains ?? []).length > 0 || !!a.matches || (a.not_contains ?? []).length > 0 || a.judge != null);
}

// parseThreshold parses "k/n" into (k, n). "all"/"any" are accepted shorthands.
export function parseThreshold(s: string): [k: number, n: number] {
  switch (s) {
    case "all":
      return [-1, -1]; // resolved against runs at grade time
    case "any":
      return [1, 0];
  }
  const parts = s.split("/", 2);
  if (parts.length !== 2) {
    throw new Error(`invalid pass_threshold ${JSON.stringify(s)} (want k/n)`);
  }
  // fmt.Sscanf("%d") semantics: skip leading spaces, read a leading integer,
  // ignore any trailing text.
  const k = scanInt(parts[0]!);
  if (k === null) {
    throw new Error(`invalid pass_threshold ${JSON.stringify(s)}: expected integer`);
  }
  const n = scanInt(parts[1]!);
  if (n === null) {
    throw new Error(`invalid pass_threshold ${JSON.stringify(s)}: expected integer`);
  }
  if (k < 0 || n <= 0 || k > n) {
    throw new Error(`invalid pass_threshold ${JSON.stringify(s)}`);
  }
  return [k, n];
}

// scanInt mimics fmt.Sscanf(part, "%d"): a leading (optionally signed) integer
// after optional whitespace, or null when there is none.
function scanInt(s: string): number | null {
  const m = /^[ \t\n\r]*([+-]?\d+)/.exec(s);
  if (!m) return null;
  return parseInt(m[1]!, 10);
}

// isKebab reports whether s is lowercase kebab-case (a-z, 0-9, '-').
export function isKebab(s: string): boolean {
  if (s === "") return false;
  for (const r of s) {
    if (!((r >= "a" && r <= "z") || (r >= "0" && r <= "9") || r === "-")) {
      return false;
    }
  }
  return s[0] !== "-" && s[s.length - 1] !== "-";
}

// missingEnv returns the RequiresEnv entries that are unset or empty. A case
// with any missing is skipped: it needs infrastructure this machine does not
// have, which is not the same as the model failing it. (Go: Case.MissingEnv.)
export function missingEnv(c: Case): string[] {
  const missing: string[] = [];
  for (const key of c.requires_env ?? []) {
    const v = process.env[key];
    if (v === undefined || v === "") {
      missing.push(key);
    }
  }
  return missing;
}
