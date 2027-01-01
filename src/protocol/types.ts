/**
 * MsgType names a wire message. In Go this is a distinct string type so that
 * a mistyped literal is a compile error. In TypeScript we use a const enum-like
 * pattern with a union type for the same compile-time safety.
 */
export type MsgType = string;

// Client → daemon
export const TypeNewConversation: MsgType = "new_conversation";
export const TypeAttach: MsgType = "attach";
export const TypeSetPlanMode: MsgType = "set_plan_mode";
export const TypeUserTurn: MsgType = "user_turn";
export const TypeSessionStop: MsgType = "session_stop";
export const TypeSessionDelete: MsgType = "session_delete";
export const TypeSessionRename: MsgType = "session_rename";
export const TypeProcessShow: MsgType = "process_show";
export const TypeProcessControl: MsgType = "process_control";
export const TypeProcessSend: MsgType = "process_send";
export const TypeProcessUpdate: MsgType = "process_update";
export const TypeToolCall: MsgType = "tool_call";
export const TypeToolDelete: MsgType = "tool_delete";
export const TypeToolVersions: MsgType = "tool_versions";
export const TypeToolRestore: MsgType = "tool_restore";
export const TypeWorkflowStop: MsgType = "workflow_stop";
export const TypeWorkflowFail: MsgType = "workflow_fail";
export const TypePluginCall: MsgType = "plugin_call";
export const TypeGoalCreate: MsgType = "goal_create";
export const TypeGoalDelete: MsgType = "goal_delete";
export const TypeGoalSetStatus: MsgType = "goal_set_status";
export const TypeGoalUpdate: MsgType = "goal_update";
export const TypeSessionHistory: MsgType = "session_history";
export const TypeSessionEvents: MsgType = "session_events";
export const TypeTurnCancel: MsgType = "turn_cancel";
export const TypeWatch: MsgType = "watch";
export const TypeJournalFollow: MsgType = "journal_follow";

// Queries (echoed back as the type of their own reply)
export const TypeStatus: MsgType = "status";
export const TypeConfig: MsgType = "config";
export const TypeSelfModel: MsgType = "self_model";
export const TypeContext: MsgType = "context";
export const TypeListGoals: MsgType = "list_goals";
export const TypeListWorkflows: MsgType = "list_workflows";
export const TypeListNotifications: MsgType = "list_notifications";
export const TypeListTools: MsgType = "list_tools";
export const TypeWasmTools: MsgType = "wasm_tools";
export const TypeListSkills: MsgType = "list_skills";
export const TypeSkillGet: MsgType = "skill_get";
export const TypeSkillCreate: MsgType = "skill_create";
export const TypeSkillUpdate: MsgType = "skill_update";
export const TypeSkillDelete: MsgType = "skill_delete";
export const TypeMemoryList: MsgType = "memory_list";
export const TypeMemoryGet: MsgType = "memory_get";
export const TypeMemorySet: MsgType = "memory_set";
export const TypeMemoryDelete: MsgType = "memory_delete";
export const TypeBackup: MsgType = "backup";
export const TypeWorkspace: MsgType = "workspace";
export const TypeDatabase: MsgType = "database";
export const TypePluginsList: MsgType = "plugins_list";
export const TypeSessionsList: MsgType = "sessions_list";
export const TypeProcessList: MsgType = "process_list";
export const TypeBoardList: MsgType = "board_list";
export const TypeBoardGet: MsgType = "board_get";
export const TypeBoardCreate: MsgType = "board_create";
export const TypeBoardUpdate: MsgType = "board_update";
export const TypeBoardDelete: MsgType = "board_delete";
export const TypeRolesList: MsgType = "roles_list";
export const TypeToolsList: MsgType = "tools_list";
export const TypeToolsReload: MsgType = "tools_reload";
export const TypeGrantsList: MsgType = "grants_list";
export const TypeListHumanRequests: MsgType = "list_human_requests";
export const TypeGrantsDecide: MsgType = "grants_decide";
export const TypeAgentList: MsgType = "agent_list";
export const TypeAgentGet: MsgType = "agent_get";
export const TypeAgentCreate: MsgType = "agent_create";
export const TypeAgentUpdate: MsgType = "agent_update";
export const TypeAgentDelete: MsgType = "agent_delete";
export const TypeAgentRun: MsgType = "agent_run";
export const TypeAgentExport: MsgType = "agent_export";
export const TypeAgentImport: MsgType = "agent_import";
export const TypeAgentApprove: MsgType = "agent_approve";
export const TypeAgentLoopGet: MsgType = "agent_loop_get";
export const TypeAgentLoopAdopt: MsgType = "agent_loop_adopt";
export const TypeAgentLoopRollback: MsgType = "agent_loop_rollback";
export const TypeAgentLoopWrite: MsgType = "agent_loop_write";

// Agent-worker channel
export const TypeAgentWorkerRegister: MsgType = "agent_worker_register";
export const TypeWorkerEvent: MsgType = "worker_event";
export const TypeWorkerResult: MsgType = "worker_result";
export const TypeWorkerToken: MsgType = "worker_token";
export const TypeWorkerTokenValidate: MsgType = "worker_token_validate";
export const TypeWorkerAsk: MsgType = "worker_ask";
export const TypeIndexTurn: MsgType = "index_turn";
export const TypeSupervisorEvent: MsgType = "supervisor_event";

// Daemon → client
export const TypeConversationID: MsgType = "conversation_id";
export const TypeOK: MsgType = "ok";
export const TypeResponse: MsgType = "response";
export const TypeDone: MsgType = "done";
export const TypeError: MsgType = "error";
export const TypeHistoryUser: MsgType = "history_user";
export const TypeHistoryError: MsgType = "history_error";
export const TypeSetName: MsgType = "set_name";
export const TypeSetInstanceName: MsgType = "set_instance_name";

// Turn progress
export const TypeToolStart: MsgType = "tool_start";
export const TypeToolEnd: MsgType = "tool_end";
export const TypeContextUpdate: MsgType = "context_update";
export const TypeResponseChunk: MsgType = "response_chunk";
export const TypeThinkingChunk: MsgType = "thinking_chunk";
export const TypeThinking: MsgType = "thinking";
export const TypeSubAgentStart: MsgType = "sub_agent_start";
export const TypeSubAgentEnd: MsgType = "sub_agent_end";
export const TypeStage: MsgType = "stage";
export const TypePlanStart: MsgType = "plan_start";
export const TypePlanEnd: MsgType = "plan_end";
export const TypeNotice: MsgType = "notice";

// worker_task / worker_answer (daemon → agent-worker child)
export const TypeWorkerTask: MsgType = "worker_task";
export const TypeWorkerAnswer: MsgType = "worker_answer";

// Human-in-the-loop (both directions)
export const TypeHumanInputRequired: MsgType = "human_input_required";
export const TypeHumanInputAnswer: MsgType = "human_input_answer";

// Status values qualifying a user_turn's outcome
export const StatusQueued = "queued";
export const StatusTurnFailed = "turn_failed";
export const StatusJournalReset = "reset";

// Context-management modes
export const ContextModeTrim = "trim";
export const ContextModeCompact = "compact";

// Workspace actions
export const WorkspaceList = "list";
export const WorkspaceRead = "read";
export const WorkspaceWrite = "write";
export const WorkspaceDelete = "delete";
export const WorkspaceActions = [WorkspaceList, WorkspaceRead, WorkspaceWrite, WorkspaceDelete];
export const MaxWorkspaceFileBytes = 32 << 20;
export const BackupWorkspace = "workspace";

// Database actions
export const DatabaseTables = "tables";
export const DatabaseRows = "rows";
export const DatabaseInsert = "insert";
export const DatabaseUpdate = "update";
export const DatabaseDelete = "delete";
export const DatabaseRun = "run";
export const DatabaseActions = [DatabaseTables, DatabaseRows, DatabaseInsert, DatabaseUpdate, DatabaseDelete, DatabaseRun];

export const MaxConversationName = 80;
export const MaxLineBytes = 64 << 20;
export const ConflictPrefix = "conflict: ";

export const GoalStatuses = ["active", "paused", "done", "archived"];

/** ServerMsgTypes is every message type the daemon may send to a client. */
export const ServerMsgTypes: MsgType[] = [
  TypeConversationID, TypeOK, TypeResponse, TypeDone, TypeError,
  TypeHistoryUser, TypeSetName, TypeSetInstanceName,
  TypeToolStart, TypeToolEnd, TypeContextUpdate, TypeResponseChunk,
  TypeThinkingChunk, TypeThinking, TypeSubAgentStart, TypeSubAgentEnd,
  TypeStage, TypePlanStart, TypePlanEnd, TypeNotice, TypeHumanInputRequired,
];

/** ClientMsgTypes is every message type a client may send to the daemon. */
export const ClientMsgTypes: MsgType[] = [
  TypeNewConversation, TypeAttach, TypeSetPlanMode, TypeUserTurn,
  TypeSessionStop, TypeSessionDelete, TypeSessionRename,
  TypeProcessShow, TypeProcessControl, TypeProcessSend, TypeProcessUpdate,
  TypeToolCall, TypeToolDelete, TypeToolVersions, TypeToolRestore,
  TypeWorkflowStop, TypeWorkflowFail, TypePluginCall,
  TypeGoalCreate, TypeGoalDelete, TypeGoalSetStatus, TypeGoalUpdate,
  TypeSessionHistory, TypeSessionEvents, TypeWatch, TypeJournalFollow,
  TypeTurnCancel, TypeStatus, TypeConfig, TypeSelfModel, TypeContext,
  TypeListGoals, TypeListWorkflows, TypeListNotifications, TypeListTools,
  TypeWasmTools, TypeListSkills, TypeSkillGet, TypeSkillCreate,
  TypeSkillUpdate, TypeSkillDelete, TypeMemoryList, TypeMemoryGet,
  TypeMemorySet, TypeMemoryDelete, TypeBackup, TypeWorkspace, TypeDatabase,
  TypePluginsList, TypeSessionsList,
  TypeProcessList, TypeBoardList, TypeBoardGet, TypeBoardCreate,
  TypeBoardUpdate, TypeBoardDelete, TypeRolesList, TypeToolsList,
  TypeToolsReload, TypeGrantsList, TypeListHumanRequests, TypeGrantsDecide,
  TypeAgentList, TypeAgentGet, TypeAgentCreate, TypeAgentUpdate,
  TypeAgentDelete, TypeAgentRun, TypeAgentExport, TypeAgentImport,
  TypeAgentApprove, TypeAgentLoopGet, TypeAgentLoopAdopt, TypeAgentLoopRollback,
  TypeAgentLoopWrite,
  TypeAgentWorkerRegister, TypeWorkerEvent,
  TypeWorkerResult, TypeWorkerToken, TypeWorkerTokenValidate, TypeWorkerAsk,
  TypeIndexTurn, TypeSupervisorEvent, TypeHumanInputAnswer,
];

/**
 * Msg is the flat JSON envelope for all daemon ↔ client communication.
 * Messages are exchanged as newline-delimited JSON (one object per line).
 */
export interface Msg {
  agent_id?: string;
  type: MsgType;
  text?: string;
  id?: string;
  name?: string;
  instance_name?: string;
  role?: string;
  tool_name?: string;
  tool_display_name?: string;
  tool_input?: unknown;
  tool_output?: string;
  backend?: string;
  ts?: number;
  context_used?: number;
  context_budget?: number;
  sub_agent_id?: string;
  status?: string;
  llm_call_n?: number;
  think?: boolean;
  limit?: number;
  turn?: number;
  after?: number;
  replay_events?: Msg[];
  pending_response?: string;
  history?: Msg[];
  interactive?: boolean;
  force_think?: boolean;
  request_id?: string;
  question?: string;
  options?: string[];
  timeout_seconds?: number;
  answer?: string;
  origin?: string;
  schedule?: string;
  pid?: number;
  event?: unknown;
  system?: string;
  parent_id?: string;
  token?: string;
}

export interface HumanRequest {
  requestId: string;
  question: string;
  options: string[];
  timeoutSeconds: number;
  origin: string;
}

export interface ProgressEvent {
  type: MsgType;
  toolName?: string;
  toolDisplayName?: string;
  toolInput?: unknown;
  toolOutput?: string;
  backend?: string;
  at?: Date;
  contextUsed?: number;
  contextBudget?: number;
  text?: string;
  subAgentId?: string;
  status?: string;
  role?: string;
  llmCallN?: number;
  think?: boolean;
  humanRequest?: HumanRequest;
}

export interface SessionInfo {
  id: string;
  name?: string;
  status: string;
  age_seconds: number;
  events?: number;
  protected?: boolean;
  attached?: boolean;
}

export interface ToolVersionInfo {
  version: number;
  written_by?: string;
  written_at: string;
  lines: number;
}

export interface ToolVersionsInfo {
  name: string;
  version: number;
  probation?: boolean;
  written_by?: string;
  updated_at: string;
  previous: ToolVersionInfo[];
}

export interface BoardTask {
  id: string;
  title: string;
  spec?: string;
  posted_by: string;
  claimed_by?: string;
  status: string;
  result?: string;
  source: string;
  role?: string;
  priority: number;
  depth: number;
  created_at: string;
  claimed_at?: string;
  finished_at?: string;
  updated_at: string;
}

export interface AgentDefinition {
  name: string;
  role?: string;
  skills?: string[];
  self_model?: unknown;
  reflection?: unknown;
  context?: string;
}

// AgentLoop is an agent's current loop runtime (adr/agent-db-consolidation.md
// §2): the blob's content address, provenance, capability declarations, the
// host ABI it was built against, and its adoption state. The bytes stay in
// the agent's database; the wire carries the description.
export interface AgentLoop {
  sha256: string;
  size: number;
  format: string;
  host_abi: number;
  capabilities: string[];
  source: string;
  author: string;
  origin_hash: string;
  toolchain: string;
  created_at: string;
  status: string;
  rollback_to: string;
  // The JS source a loop was authored from, when it was (§2): the Builder
  // edits it the way it edits a skill. Empty for a blob adopted without one.
  source_sha256: string;
  source_text: string;
}

export interface Agent {
  id: string;
  version: number;
  status: string;
  definition: AgentDefinition;
  created_at: string;
  updated_at: string;
}

export interface AgentRunResult {
  agent_id: string;
  conversation_id: string;
  role?: string;
}

export interface AgentExportResult {
  filename: string;
  tar_base64: string;
}

export interface AgentImportRequest {
  tar_base64: string;
}

export interface ProcessLogLine {
  at: string;
  outcome: string;
  detail?: string;
}

export interface ProcessInfo {
  version?: number;
  probation?: boolean;
  id: string;
  tool: string;
  mode: string;
  state: string;
  stopped_by?: string;
  stopped_at?: string;
  trigger: string;
  session?: string;
  attached?: boolean;
  goal?: string;
  report_to?: string;
  role?: string;
  budget_turns: number;
  budget_turns_per_day: number;
  budget_tokens: number;
  budget_tokens_per_day: number;
  budget_resets_at?: string;
  calls?: number;
  cycles?: number;
  failures?: number;
  last_error?: string;
  last_call_at?: string;
  next_at?: string;
  generated?: boolean;
  recent?: ProcessLogLine[];
}

export interface ToolSummary {
  plugin: string;
  name: string;
  description: string;
  input_schema?: unknown;
}

export interface PluginStatus {
  name: string;
  source: string;
  loaded: boolean;
  tools?: string[];
  error?: string;
  disabled?: boolean;
}

export interface CapabilityGrantInfo {
  id: string;
  source: string;
  capability: string;
  params?: string;
  request_id?: string;
  agent_id?: string;
  created_at: string;
}

export interface CapabilityRequestInfo {
  id: string;
  agent_id: string;
  tool_name?: string;
  capability: string;
  params?: string;
  reason?: string;
  status: string;
  created_at: string;
  decided_at?: string;
}

export interface CapabilityState {
  grants: CapabilityGrantInfo[];
  requests: CapabilityRequestInfo[];
}

export interface SandboxedToolStatus {
  name: string;
  kind?: string;
  loaded: boolean;
  generated?: boolean;
  capabilities?: string;
  description?: string;
  manifest_path?: string;
  error?: string;
  timeout?: string;
  deps?: string[];
}

export interface SubAgentInfo {
  id: string;
  description: string;
  role?: string;
}

export interface AgentInfo {
  id: string;
  name?: string;
  role?: string;
  plan_mode?: string;
}

export interface QueueStat {
  pending: number;
  inflight: number;
  max_concurrent: number;
}

export interface SelfModelEntry {
  key: string;
  value: string;
}

export interface StatusInfo {
  agents: AgentInfo[];
  sub_agents?: SubAgentInfo[];
  plugins: string[];
  uptime: string;
  llm_queue?: QueueStat;
  max_running?: number;
  provider?: string;
  model?: string;
  instance_name?: string;
}

export interface SkillInfo {
  name: string;
  description: string;
  tags: string[];
  source: string;
}

export interface SkillDetail extends SkillInfo {
  content: string;
}

export interface BackupResult {
  path: string;
  name: string;
  bytes: number;
  files?: number;
  skipped?: number;
}

export interface WorkspaceArgs {
  path?: string;
  content?: string; // base64
  if_version?: string;
}

export interface WorkspaceEntry {
  name: string;
  path: string;
  dir?: boolean;
  bytes: number;
  modified: string;
  version?: string;
  trashed?: string;
}

export interface WorkspaceListing {
  path: string;
  entries: WorkspaceEntry[];
}

export interface WorkspaceFile extends WorkspaceEntry {
  content: string; // base64
}

export interface DatabaseArgs {
  table?: string;
  offset?: number;
  limit?: number;
  rowid?: number;
  values?: Record<string, unknown>;
  sql?: string;
  args?: unknown[];
}

export interface MemoryEntry {
  key: string;
  bytes: number;
  updated_at?: string;
}

export interface MemoryValue {
  key: string;
  value: string;
}

export interface GoalCreateResult {
  goal: unknown;
  pursue_session: string;
}

export interface GoalDeleteResult {
  deleted: string[];
  session_stopped: boolean;
}

export interface JournalEvent {
  seq: number;
  agent_id: string;
  turn: number;
  span_id: string;
  parent_span_id?: string;
  type: string;
  ts: string;
  payload?: unknown;
}

export interface PendingQuestion {
  id: string;
  agent_id: string;
  question: string;
  options?: string[];
  created_at: string;
  expires_at: string;
}

export interface RoleInfo {
  name: string;
  description?: string;
  all_tools: boolean;
  tools?: string[];
  delegates: boolean;
  leaf: boolean;
  spawns_goals: boolean;
  persists: boolean;
  interactive: boolean;
}

export interface AttachResult {
  agentId: string;
  name: string;
  instanceName: string;
  role: string;
  replayEvents: Msg[];
  pendingResponse: string;
  history: Msg[];
}

export enum TurnOutcome {
  Completed = 0,
  Failed = 1,
  Queued = 2,
}
