package protocol

import (
	"encoding/base64"
	"encoding/json"
	"strconv"
	"time"
)

// MsgType names a wire message. It is a distinct type rather than a bare string
// so that a mistyped literal is a compile error rather than a message the daemon
// silently fails to route — the switch in runtime.Daemon dispatches on these, and
// an unrecognized type reaches the default branch at runtime with no other signal.
//
// The underlying type is string, so the JSON encoding is unchanged: a MsgType
// marshals and unmarshals exactly as the literal it replaces. This is a
// compile-time change only and does not move the wire format.
//
// Note that these are *wire* message types. The event journal has its own type
// vocabulary (`turn_start`, `llm_request`, …) which overlaps this one by
// coincidence on a few names and is not interchangeable with it; see
// spec/contracts/event-journal.md.
type MsgType string

// Client → daemon.
const (
	TypeNewConversation MsgType = "new_conversation"
	TypeAttach          MsgType = "attach"
	TypeSetPlanMode     MsgType = "set_plan_mode"
	TypeUserTurn        MsgType = "user_turn"
	TypeSessionStop     MsgType = "session_stop"
	TypeSessionDelete   MsgType = "session_delete"
	TypeSessionRename   MsgType = "session_rename"
	TypeProcessShow     MsgType = "process_show"
	TypeProcessControl  MsgType = "process_control"
	TypeProcessSend     MsgType = "process_send"
	TypeToolCall        MsgType = "tool_call"
	TypeToolDelete      MsgType = "tool_delete"
	TypeToolVersions    MsgType = "tool_versions"
	TypeToolRestore     MsgType = "tool_restore"
	TypeWorkflowStop    MsgType = "workflow_stop"
	TypeWorkflowFail    MsgType = "workflow_fail"
	TypePluginCall      MsgType = "plugin_call"
	TypeGoalCreate      MsgType = "goal_create"
	TypeGoalDelete      MsgType = "goal_delete"
	TypeGoalSetStatus   MsgType = "goal_set_status"
	TypeSessionHistory  MsgType = "session_history"
	TypeSessionEvents   MsgType = "session_events"
	TypeTurnCancel      MsgType = "turn_cancel"

	// Watch turns its connection into a one-way feed of a session's progress
	// events. It is answered like a query (the type echoed back) and then the
	// connection carries nothing else until either side closes it.
	TypeWatch MsgType = "watch"

	// JournalFollow turns its connection into a feed of the whole journal, every
	// session's events and the state changes the store records. The reply echoes
	// the type with After set to where the feed starts; each later message, of
	// the same type, carries a batch of events in Text.
	TypeJournalFollow MsgType = "journal_follow"

	// Queries. Each is echoed back as the type of its own reply, with the
	// payload in Text — so these appear in both directions.
	TypeStatus            MsgType = "status"
	TypeConfig            MsgType = "config"
	TypeSelfModel         MsgType = "self_model"
	TypeContext           MsgType = "context"
	TypeListGoals         MsgType = "list_goals"
	TypeListWorkflows     MsgType = "list_workflows"
	TypeListNotifications MsgType = "list_notifications"
	TypeListTools         MsgType = "list_tools"
	TypeListSkills        MsgType = "list_skills"
	TypeSkillGet          MsgType = "skill_get"
	TypeSkillCreate       MsgType = "skill_create"
	TypeSkillUpdate       MsgType = "skill_update"
	TypeSkillDelete       MsgType = "skill_delete"
	TypeMemoryList        MsgType = "memory_list"
	TypeMemoryGet         MsgType = "memory_get"
	TypeMemorySet         MsgType = "memory_set"
	TypeMemoryDelete      MsgType = "memory_delete"
	TypeBackup            MsgType = "backup"
	TypeWorkspace         MsgType = "workspace"
	TypeDatabase          MsgType = "database"
	TypePluginsList       MsgType = "plugins_list"
	TypePluginsReload     MsgType = "plugins_reload"
	TypePluginInstall     MsgType = "plugin_install"
	TypeSessionsList      MsgType = "sessions_list"
	TypeProcessList       MsgType = "process_list"
	TypeBoardList         MsgType = "board_list"
	TypeBoardGet          MsgType = "board_get"
	TypeBoardCreate       MsgType = "board_create"
	TypeBoardUpdate       MsgType = "board_update"
	TypeBoardDelete       MsgType = "board_delete"
	TypeRolesList         MsgType = "roles_list"
	TypeToolsList         MsgType = "tools_list"
	TypeToolsReload       MsgType = "tools_reload"
	TypeGrantsList        MsgType = "grants_list"
	TypeListHumanRequests MsgType = "list_human_requests"
	TypeGrantsDecide      MsgType = "grants_decide"
	TypeAgentList         MsgType = "agent_list"
	TypeAgentGet          MsgType = "agent_get"
	TypeAgentCreate       MsgType = "agent_create"
	TypeAgentUpdate       MsgType = "agent_update"
	TypeAgentDelete       MsgType = "agent_delete"
	TypeAgentRun          MsgType = "agent_run"
	TypeAgentExport       MsgType = "agent_export"
	TypeAgentImport       MsgType = "agent_import"
	TypeAgentApprove      MsgType = "agent_approve"

	// Agent-worker channel (adr/agent-processes.md): a spawned `nine
	// agent-worker` child connects to the daemon socket and speaks this small
	// set. register binds the connection to an agent id and pid; worker_event
	// appends one progress/journal event (agent_id is forced from the binding,
	// never trusted from the payload); worker_result delivers the final answer.
	TypeAgentWorkerRegister MsgType = "agent_worker_register"
	TypeWorkerEvent         MsgType = "worker_event"
	TypeWorkerResult        MsgType = "worker_result"
	// worker_token mints a scoped, short-lived bearer token for API access
	// (adr/agent-processes.md Q5): agent_id + role + timeout_seconds = ttl.
	// worker_token_validate checks one (used by the API server's auth).
	TypeWorkerToken         MsgType = "worker_token"
	TypeWorkerTokenValidate MsgType = "worker_token_validate"
	// worker_ask raises a human question from an agent-worker child
	// (question, options; parent_id owns the pending request).
	TypeWorkerAsk MsgType = "worker_ask"
	// index_turn hands one completed turn to the daemon's related-session
	// indexer (adr/agent-processes.md P4): agent_id + text = JSON {seq, result}.
	TypeIndexTurn MsgType = "index_turn"
	// supervisor_event forwards one journaled supervisor event from the P4
	// `nine supervisor-worker` child to the daemon, so the reaction runs
	// daemon-side with the store single-owner: agent_id + after = journal seq,
	// text = JSON {kind, payload}.
	TypeSupervisorEvent MsgType = "supervisor_event"
)

// Daemon → client.
const (
	TypeConversationID  MsgType = "conversation_id"
	TypeOK              MsgType = "ok"
	TypeResponse        MsgType = "response"
	TypeDone            MsgType = "done"
	TypeError           MsgType = "error"
	TypeHistoryUser     MsgType = "history_user"
	TypeHistoryError    MsgType = "history_error"
	TypeSetName         MsgType = "set_name"
	TypeSetInstanceName MsgType = "set_instance_name"

	// Turn progress.
	TypeToolStart     MsgType = "tool_start"
	TypeToolEnd       MsgType = "tool_end"
	TypeContextUpdate MsgType = "context_update"
	TypeResponseChunk MsgType = "response_chunk"
	TypeThinkingChunk MsgType = "thinking_chunk"
	TypeThinking      MsgType = "thinking"
	TypeSubAgentStart MsgType = "sub_agent_start"
	TypeSubAgentEnd   MsgType = "sub_agent_end"
	TypeStage         MsgType = "stage"
	TypePlanStart     MsgType = "plan_start"
	TypePlanEnd       MsgType = "plan_end"
	TypeNotice        MsgType = "notice"

	// worker_task (daemon → agent-worker child): the run to execute. Text is
	// the assembled prompt (system prompt + task), ID the board task id.
	TypeWorkerTask MsgType = "worker_task"
	// worker_answer (daemon → agent-worker child): resolves a worker_ask.
	TypeWorkerAnswer MsgType = "worker_answer"
)

// Status values that qualify a user_turn's outcome, carried in Msg.Status.
//
// A user_turn is answered three ways: the turn runs and ends with "response"
// then "done"; it runs and fails, ending with "error"; or the session is busy
// and the message is queued, answered by a "notice". Without a marker the last
// two are ambiguous on the wire — a notice can also arrive mid-turn, and an
// error can also reject a turn that never started — so a client that does not
// stream the turn itself (a WebSocket submitting turns while it watches) could
// not tell when its submission was settled.
const (
	// StatusQueued marks the notice answering a user_turn that was queued
	// because the session was mid-turn. Nothing else follows on that connection.
	StatusQueued = "queued"
	// StatusTurnFailed marks an "error" that is a turn's outcome — the turn ran
	// and failed — as opposed to one rejecting the request before any turn.
	StatusTurnFailed = "turn_failed"
)

// ServerMsgTypes is every message type the daemon may send to a client.
//
// The mirror of ClientMsgTypes, and it exists for the mirror-image failure: a
// type the daemon emits that no client renders is invisible in exactly the way
// an unhandled client message is not. The daemon gets an "unknown message type"
// reply; a client that ignores a progress event just quietly shows nothing, and
// the feature looks unimplemented rather than unwired.
//
// Keep it in step with the const block above.
var ServerMsgTypes = []MsgType{
	TypeConversationID,
	TypeOK,
	TypeResponse,
	TypeDone,
	TypeError,
	TypeHistoryUser,
	TypeSetName,
	TypeSetInstanceName,
	TypeToolStart,
	TypeToolEnd,
	TypeContextUpdate,
	TypeResponseChunk,
	TypeThinkingChunk,
	TypeThinking,
	TypeSubAgentStart,
	TypeSubAgentEnd,
	TypeStage,
	TypePlanStart,
	TypePlanEnd,
	TypeNotice,
	TypeHumanInputRequired,
}

// ClientMsgTypes is every message type a client may send to the daemon. The
// daemon's dispatch switch must handle all of them; anything else reaches its
// default branch and comes back as "unknown message type".
//
// This exists so that requirement is testable rather than assumed: a constant
// added above but never wired into the switch is otherwise invisible until a
// client sends it. Keep it in step with the two const blocks above — the
// dispatch test is what makes forgetting it fail.
var ClientMsgTypes = []MsgType{
	TypeNewConversation,
	TypeAttach,
	TypeSetPlanMode,
	TypeUserTurn,
	TypeSessionStop,
	TypeSessionDelete,
	TypeSessionRename,
	TypeProcessShow,
	TypeProcessControl,
	TypeProcessSend,
	TypeToolCall,
	TypeToolDelete,
	TypeToolVersions,
	TypeToolRestore,
	TypeWorkflowStop,
	TypeWorkflowFail,
	TypePluginCall,
	TypeGoalCreate,
	TypeGoalDelete,
	TypeGoalSetStatus,
	TypeSessionHistory,
	TypeSessionEvents,
	TypeWatch,
	TypeJournalFollow,
	TypeTurnCancel,
	TypeStatus,
	TypeConfig,
	TypeSelfModel,
	TypeContext,
	TypeListGoals,
	TypeListWorkflows,
	TypeListNotifications,
	TypeListTools,
	TypeListSkills,
	TypeSkillGet,
	TypeSkillCreate,
	TypeSkillUpdate,
	TypeSkillDelete,
	TypeMemoryList,
	TypeMemoryGet,
	TypeMemorySet,
	TypeMemoryDelete,
	TypeBackup,
	TypeWorkspace,
	TypeDatabase,
	TypePluginsList,
	TypePluginsReload,
	TypePluginInstall,
	TypeSessionsList,
	TypeProcessList,
	TypeBoardList,
	TypeBoardGet,
	TypeBoardCreate,
	TypeBoardUpdate,
	TypeBoardDelete,
	TypeRolesList,
	TypeToolsList,
	TypeToolsReload,
	TypeGrantsList,
	TypeListHumanRequests,
	TypeGrantsDecide,
	TypeAgentList,
	TypeAgentGet,
	TypeAgentCreate,
	TypeAgentUpdate,
	TypeAgentDelete,
	TypeAgentRun,
	TypeAgentExport,
	TypeAgentImport,
	TypeAgentApprove,
	TypeAgentWorkerRegister,
	TypeWorkerEvent,
	TypeWorkerResult,
	TypeWorkerToken,
	TypeWorkerTokenValidate,
	TypeWorkerAsk,
	TypeIndexTurn,
	TypeSupervisorEvent,
	TypeHumanInputAnswer,
}

// Human-in-the-loop travels in both directions: the daemon asks, the client answers.
const (
	TypeHumanInputRequired MsgType = "human_input_required"
	TypeHumanInputAnswer   MsgType = "human_input_answer"
)

// Msg is the flat JSON envelope for all daemon ↔ client communication.
// Messages are exchanged as newline-delimited JSON (one object per line).
//
// The types below are named by the MsgType constants above; the list here
// documents which fields each one carries, which the envelope cannot express.
//
// Client → daemon:
//
//	"new_conversation" — create a new conversation; AgentID empty
//	"attach"           — reconnect to an existing conversation; AgentID set
//	"set_plan_mode"    — change reasoning mode live; AgentID + Text (off|plan-only|always)
//	"user_turn"        — send a message; AgentID + Text set
//	"status"           — request daemon status; no extra fields
//	"list_goals"        — request goal list; no extra fields
//	"list_workflows"    — request workflow list; no extra fields
//	"workflow_stop"    — cancel an active workflow; Text = workflow ID
//	"workflow_fail"    — mark workflow(s) as failed; Text = workflow ID or "--all"
//	"session_stop"     — terminate a session; AgentID set, or Text = "--all"
//	"plugins_list"     — request the plugin roster; no extra fields
//	"plugins_reload"   — re-scan the user-plugin dir and reload; no extra fields
//	"plugin_install"   — install a user plugin into a running Nine (operator only,
//	                     never a model tool; adr/agents-concept.md A7); Text = JSON
//	                     {"files": {relpath: base64, ...}} — one <name>.toml manifest
//	                     plus its entrypoint and sidecars
//	"tools_list"       — request the sandboxed-tool roster; no extra fields
//	"tools_reload"     — re-scan the sandboxed-tool dir and reload; no extra fields
//	"grants_list"      — capability requests and grants; no extra fields
//	"grants_decide"    — settle a capability request or revoke a grant;
//	                     RequestID = the id, Text = approve|deny|revoke
//	"list_skills"      — request the skill catalog; no extra fields
//	"skill_get"        — request one skill with its body; Text = skill name
//	"skill_create"     — write a new skill (operator REST only, never a model
//	                     tool; adr/agents-concept.md A8, Q23); Text = JSON
//	                     {name, description, tags, content}
//	"skill_update"     — patch one skill; ID = name, Text = JSON patch
//	"skill_delete"     — delete one skill; ID = name
//	"memory_set"       — set one memory key (operator REST only); Text = JSON
//	                     {key, value}
//	"memory_delete"    — delete one memory key; Text = key
//	"backup"           — write a snapshot to a temporary file; Text = "workspace" to
//	                     include the workspace, else empty
//	"workspace"        — a workspace file operation; Text = list|read|write|delete,
//	                     ToolInput = JSON WorkspaceArgs
//	"database"         — a database operation; Text = tables|rows|insert|update|delete|run,
//	                     ToolInput = JSON DatabaseArgs
//	"goal_create"      — create a goal as the operator; Text = description,
//	                     ID = parent goal id (optional; empty for a top-level goal)
//	"goal_delete"      — delete a goal, its sub-goals, and stop its session; Text = goal ID
//	"goal_set_status"  — set a goal's status as the operator; ID = goal ID,
//	                     Text = active|paused|done|archived
//	"session_history"  — a session's transcript from the journal; AgentID set
//	"session_events"   — a session's raw journal; AgentID set, Turn = 0 for every
//	                     turn, N for turn N, or -1 for the latest turn
//	"watch"            — follow a session's progress events; AgentID set
//	"agent_list"       — request the stored agent definitions; no extra fields
//	"agent_get"        — one agent definition; ID = agent id
//	"agent_create"     — create an agent; Text = JSON AgentDefinition
//	"agent_update"     — update an agent; ID = agent id, Text = JSON patch
//	"agent_delete"     — delete an agent and its versions; ID = agent id
//	"agent_run"        — start a conversation from an agent; ID = agent id,
//	                     Interactive marks the session HITL-eligible
//	"agent_export"     — export an agent as a bundle tar; ID = agent id,
//	                     Text reply carries JSON AgentExportResult (base64 tar)
//	"agent_import"     — import a bundle tar; Text = JSON AgentImportRequest
//	                     (base64 tar); the agent lands staged until approved
//	"agent_approve"    — approve a staged (imported) agent; ID = agent id
//
// Daemon → client:
//
//	"conversation_id"  — new conversation created; ID set
//	"ok"               — attach succeeded; AgentID echoed
//	"response"         — assistant reply; AgentID + Text set
//	"done"             — turn complete; AgentID set
//	"error"            — failure; Text carries the error message
//	"status"           — daemon status; Text carries JSON-encoded StatusInfo
//	"list_goals"        — goal list; Text carries JSON-encoded goal array
//	"list_workflows"    — workflow list; Text carries JSON-encoded workflow array
//	"workflow_stop"    — stop result; Text = "stopped"
//	"workflow_fail"    — fail result; Text = "failed"
//	"plugins_list"     — plugin roster; Text carries JSON-encoded PluginStatus array
//	"plugins_reload"   — reload result; Text carries the JSON-encoded PluginStatus array
//	"plugin_install"   — install result; Text carries the JSON-encoded PluginStatus array
//	"tools_list"       — sandboxed-tool roster; Text carries JSON-encoded SandboxedToolStatus array
//	"tools_reload"     — reload result; Text carries the JSON-encoded SandboxedToolStatus array
//	"grants_list"      — capability state; Text carries JSON-encoded CapabilityState
//	"grants_decide"    — decision result; Text carries a human-readable sentence
//	"tool_start"       — tool call started; ToolName + ToolInput + Timestamp set
//	"tool_end"         — tool call finished; ToolName + ToolInput + ToolOutput + Timestamp set
//	"context_update"   — context assembled; ContextUsed + ContextBudget set
//	"response_chunk"   — streamed text token; Text carries the chunk
//	"thinking_chunk"   — streamed reasoning token; Text carries the chunk
//	"sub_agent_start"  — a sub-agent was spawned; SubAgentID + Text (task) + Role + Timestamp set
//	"sub_agent_end"    — a sub-agent finished; SubAgentID + Text (task) + Status + Role + Timestamp set
//	"stage"            — the turn entered a named waiting phase; Text carries the label
//	"list_skills"      — skill catalog; Text carries JSON {"skills": [SkillInfo]}
//	"skill_get"        — one skill; Text carries JSON SkillDetail
//	"skill_create"     — the created skill; Text carries JSON SkillDetail
//	"skill_update"     — the updated skill; Text carries JSON SkillDetail
//	"skill_delete"     — Text = "deleted <name>"
//	"memory_set"       — Text = "ok"
//	"memory_delete"    — Text = "deleted <key>"
//	"backup"           — the snapshot written; Text carries JSON BackupResult
//	"workspace"        — Text carries JSON: WorkspaceListing (list), WorkspaceFile
//	                     (read), WorkspaceEntry (write, delete)
//	"database"         — Text carries JSON: {"tables": [...]} (tables), a page of
//	                     rows (rows), what a statement did (insert, update, delete, run)
//	"goal_create"      — created goal; Text carries JSON-encoded GoalCreateResult
//	"goal_delete"      — deletion result; Text carries JSON-encoded GoalDeleteResult
//	"goal_set_status"  — the updated goal; Text carries it as JSON
//	"session_history"  — transcript; Text carries a JSON array of Msg (history_user,
//	                     tool_start, tool_end, sub_agent_start, sub_agent_end, response)
//	"session_events"   — journal; Text carries a JSON array of JournalEvent
//	"watch"            — watch accepted; AgentID echoed. Then, for every turn the
//	                     session runs whatever started it: its progress events,
//	                     "response" (or "error" with AgentID), and "done"
//	"agent_list"       — agent list; Text carries JSON []Agent
//	"agent_get"        — one agent; Text carries JSON Agent
//	"agent_create"     — the created agent; Text carries JSON Agent
//	"agent_update"     — the updated agent; Text carries JSON Agent
//	"agent_delete"     — deletion result; Text = "deleted"
//	"agent_run"        — run result; Text carries JSON AgentRunResult
//	"agent_export"     — export result; Text carries JSON AgentExportResult
//	"agent_import"     — the imported (staged) agent; Text carries JSON Agent
//	"agent_approve"    — the approved agent; Text carries JSON Agent
type Msg struct {
	AgentID         string          `json:"agent_id,omitempty"`
	Type            MsgType         `json:"type"`
	Text            string          `json:"text,omitempty"`
	ID              string          `json:"id,omitempty"`
	Name            string          `json:"name,omitempty"`
	InstanceName    string          `json:"instance_name,omitempty"` // conversation_id/ok reply and set_instance_name event: the daemon's display name
	Role            string          `json:"role,omitempty"`          // conversation_id/ok reply: session's role; sub_agent_start/end: sub-agent's resolved leaf role
	ToolName        string          `json:"tool_name,omitempty"`
	ToolDisplayName string          `json:"tool_display_name,omitempty"`
	ToolInput       json.RawMessage `json:"tool_input,omitempty"`
	ToolOutput      string          `json:"tool_output,omitempty"`
	Backend         string          `json:"backend,omitempty"` // tool_start/tool_end: which backend runs the tool
	Timestamp       int64           `json:"ts,omitempty"`      // unix millis
	ContextUsed     int             `json:"context_used,omitempty"`
	ContextBudget   int             `json:"context_budget,omitempty"`
	SubAgentID      string          `json:"sub_agent_id,omitempty"`
	Status          string          `json:"status,omitempty"`     // sub_agent_end: "done" | "failed" | "timed_out"; notice/error answering user_turn: StatusQueued | StatusTurnFailed
	LLMCallN        int             `json:"llm_call_n,omitempty"` // thinking: 1-based LLM call count within the current turn
	Think           bool            `json:"think,omitempty"`      // thinking: this call requests native thinking and will stream thinking chunks
	// Limit bounds a listing reply — how many recent log lines standing_show
	// returns. Additive and omitempty, so a client that never sets it produces
	// exactly the bytes it produced before (R-PROTO.1).
	Limit int `json:"limit,omitempty"`

	// Turn selects a turn of a session's journal for session_events: 0 for every
	// turn, N for turn N, -1 for the latest. Additive and omitempty, like Limit.
	Turn int `json:"turn,omitempty"`

	// After is a journal seq. On journal_follow from the client it is the last
	// event the client has: the feed resumes after it, and 0 starts from now
	// (less Limit events of backlog). On the reply it is where the feed starts.
	After int64 `json:"after,omitempty"`

	// attach ok: recent tool events and last completed response for replay on reattach.
	ReplayEvents    []Msg  `json:"replay_events,omitempty"`
	PendingResponse string `json:"pending_response,omitempty"`

	// attach ok: the full multi-turn transcript (user prompts, tool activity, and
	// assistant responses, in order) so a reattaching client shows the whole
	// conversation as it was, not a blank screen. Takes precedence over
	// ReplayEvents/PendingResponse when present.
	History []Msg `json:"history,omitempty"`

	// new_conversation: marks the session interactive (HITL-eligible).
	Interactive bool `json:"interactive,omitempty"`

	// user_turn: forces native thinking / the analysis pass for this turn (/think)
	ForceThink bool `json:"force_think,omitempty"`

	// human-in-the-loop (see internal/runtime/hitl.go):
	//   human_input_required (daemon → client): RequestID, Question, Options, TimeoutSeconds, Origin
	//   human_input_answer   (client → daemon): AgentID, RequestID, Answer
	//
	// Origin attributes a question raised by a sub-agent rather than by the
	// session itself ("sub-agent \"researcher\" · <task>"). Empty when the
	// session's own loop is asking. AgentID stays the *owning* session — the one
	// whose progress stream carries the message and whose ID answers it — so a
	// client needs no knowledge of sub-agent IDs to reply.
	RequestID      string   `json:"request_id,omitempty"`
	Question       string   `json:"question,omitempty"`
	Options        []string `json:"options,omitempty"`
	TimeoutSeconds int      `json:"timeout_seconds,omitempty"`
	Answer         string   `json:"answer,omitempty"`
	Origin         string   `json:"origin,omitempty"`
	// Schedule is goal_create's cadence for a recurring top-level goal: a
	// duration ("24h") or a cron expression.
	Schedule string `json:"schedule,omitempty"`

	// agent_worker_register: the child process's pid, recorded in the daemon's
	// pid registry so a crashed daemon's orphans are swept at boot.
	Pid int `json:"pid,omitempty"`
	// worker_event: one progress/journal event as a serialized Msg. The daemon
	// forces agent_id from the connection's register binding onto it.
	Event json.RawMessage `json:"event,omitempty"`
	// worker_task: the assembled system prompt; text carries the task itself.
	System string `json:"system,omitempty"`
	// agent_worker_register: the spawning session's agent id. Approval gates
	// raised by the child are owned by that session (R-HITL.5), so a human
	// watching it answers them.
	ParentID string `json:"parent_id,omitempty"`
	// tool_call/plugin_call with tool llm_complete: a scoped worker bearer
	// token, for token-authenticated (non-worker-connection) callers such as
	// the REST alias (adr/agent-processes.md P2). Empty on worker connections.
	Token string `json:"token,omitempty"`
}

// HumanRequest is a pending request for human input, surfaced to a client as
// part of a ProgressEvent. Origin is empty for a question from the session's
// own loop and names the sub-agent for a delegated one.
type HumanRequest struct {
	RequestID      string
	Question       string
	Options        []string
	TimeoutSeconds int
	Origin         string
}

// ProgressEvent is a structured progress update delivered to a client
// during a turn. It is constructed by the client from streaming Msgs.
type ProgressEvent struct {
	Type            MsgType // "tool_start" | "tool_end" | "context_update" | "response_chunk" | "thinking_chunk" | "sub_agent_start" | "sub_agent_end" | "thinking" | "plan_start" | "plan_end" | "notice" | "set_instance_name"
	ToolName        string
	ToolDisplayName string
	ToolInput       json.RawMessage
	ToolOutput      string
	Backend         string // tool_start/tool_end: which backend runs the tool
	At              time.Time
	ContextUsed     int           // set when Type == "context_update"
	ContextBudget   int           // set when Type == "context_update"
	Text            string        // set when Type == "response_chunk"/"thinking_chunk" or "sub_agent_start"/"sub_agent_end" (task description)
	SubAgentID      string        // set when Type == "sub_agent_start" or "sub_agent_end"
	Status          string        // set when Type == "sub_agent_end"
	Role            string        // set when Type == "sub_agent_start"/"sub_agent_end": the sub-agent's resolved leaf role
	LLMCallN        int           // set when Type == "thinking"; 1-based LLM call count within the current turn
	Think           bool          // set when Type == "thinking"; the call streams reasoning (thinking_chunk)
	HumanRequest    *HumanRequest // set when Type == "human_input_required"
}

// SessionInfo describes one session for the "sessions_list" response.
//
// Protected says the retention reaper may not take it — the session has an
// active goal or an active session plan, so it is idle by design rather than
// abandoned. It is on the wire because an operator reading `nine sessions`
// needs to know why an old session is not being reaped.
type SessionInfo struct {
	ID         string `json:"id"`
	Name       string `json:"name,omitempty"`
	Status     string `json:"status"`
	AgeSeconds int    `json:"age_seconds"`
	Events     int    `json:"events,omitempty"`
	Protected  bool   `json:"protected,omitempty"`
	Attached   bool   `json:"attached,omitempty"`
}

// ToolVersionsInfo is a tool Nine wrote and the versions it keeps, for
// "tool_versions".
type ToolVersionsInfo struct {
	Name      string `json:"name"`
	Version   int    `json:"version"`
	Probation bool   `json:"probation,omitempty"`
	WrittenBy string `json:"written_by,omitempty"`
	UpdatedAt string `json:"updated_at"`
	// Previous are the kept versions, newest first.
	Previous []ToolVersionInfo `json:"previous"`
}

// ToolVersionInfo is one kept version.
type ToolVersionInfo struct {
	Version   int    `json:"version"`
	WrittenBy string `json:"written_by,omitempty"`
	WrittenAt string `json:"written_at"`
	// Lines is the size of its source, a hint of what changed.
	Lines int `json:"lines"`
}

// ProcessInfo describes one process for the "process_list" and "process_show"
// responses (adr/process-sessions.md §9). Recent is filled by show only — the
// roster stays one line per process.
// BoardTask is one board row over the wire (adr/orchestrator-board.md §2.1).
type BoardTask struct {
	ID         string `json:"id"`
	Title      string `json:"title"`
	Spec       string `json:"spec,omitempty"`
	PostedBy   string `json:"posted_by"`
	ClaimedBy  string `json:"claimed_by,omitempty"`
	Status     string `json:"status"`
	Result     string `json:"result,omitempty"`
	Source     string `json:"source"`
	Role       string `json:"role,omitempty"`
	Priority   int    `json:"priority"`
	Depth      int    `json:"depth"`
	CreatedAt  string `json:"created_at"`
	ClaimedAt  string `json:"claimed_at,omitempty"`
	FinishedAt string `json:"finished_at,omitempty"`
	UpdatedAt  string `json:"updated_at"`
}

// Context-management modes for an agent (adr/context-compaction.md). Trim is
// the current default: the context builder drops the oldest messages under
// budget. Compact folds the older conversation into a model-written summary
// carried in the system prompt — the intended future default.
const (
	ContextModeTrim    = "trim"
	ContextModeCompact = "compact"
)

// AgentDefinition is the composable bundle an agent is made of
// (adr/agents-concept.md A3): its role, skills, self-model and reflection.
// SelfModel and Reflection are free-form JSON, empty when unset.
// Context is the agent's context-management mode: "" inherits the daemon
// default ([context] mode in nine.toml), "trim" or "compact" override it.
type AgentDefinition struct {
	Name       string          `json:"name"`
	Role       string          `json:"role,omitempty"`
	Skills     []string        `json:"skills,omitempty"`
	SelfModel  json.RawMessage `json:"self_model,omitempty"`
	Reflection json.RawMessage `json:"reflection,omitempty"`
	Context    string          `json:"context,omitempty"`
}

// Agent is a stored agent definition with its identity and version
// (adr/agents-concept.md A5; definitions are versioned, Q14). Status is
// "active" or "staged" — an imported agent is staged until approved (Q30).
type Agent struct {
	ID         string          `json:"id"`
	Version    int             `json:"version"`
	Status     string          `json:"status"`
	Definition AgentDefinition `json:"definition"`
	CreatedAt  string          `json:"created_at"`
	UpdatedAt  string          `json:"updated_at"`
}

// AgentRunResult is the agent_run reply: the conversation started from the agent.
type AgentRunResult struct {
	AgentID        string `json:"agent_id"`
	ConversationID string `json:"conversation_id"`
	Role           string `json:"role,omitempty"`
}

// AgentExportResult is the agent_export reply: the bundle as a base64 tar.
type AgentExportResult struct {
	Filename  string `json:"filename"`
	TarBase64 string `json:"tar_base64"`
}

// AgentImportRequest is the agent_import payload: a bundle as a base64 tar.
type AgentImportRequest struct {
	TarBase64 string `json:"tar_base64"`
}

type ProcessInfo struct {
	// Version and Probation describe a written process's program.
	Version   int    `json:"version,omitempty"`
	Probation bool   `json:"probation,omitempty"`
	ID        string `json:"id"`
	Tool      string `json:"tool"`
	Mode      string `json:"mode"`
	State     string `json:"state"`
	StoppedBy string `json:"stopped_by,omitempty"`
	StoppedAt string `json:"stopped_at,omitempty"`
	Trigger   string `json:"trigger"`
	Session   string `json:"session,omitempty"`
	Attached  bool   `json:"attached,omitempty"`
	Goal      string `json:"goal,omitempty"`
	ReportTo  string `json:"report_to,omitempty"`
	Role      string `json:"role,omitempty"`

	BudgetTurns        int    `json:"budget_turns"`
	BudgetTurnsPerDay  int    `json:"budget_turns_per_day"`
	BudgetTokens       int    `json:"budget_tokens"`
	BudgetTokensPerDay int    `json:"budget_tokens_per_day"`
	BudgetResetsAt     string `json:"budget_resets_at,omitempty"`

	Calls      int              `json:"calls,omitempty"`
	Cycles     int              `json:"cycles,omitempty"`
	Failures   int              `json:"failures,omitempty"`
	LastError  string           `json:"last_error,omitempty"`
	LastCallAt string           `json:"last_call_at,omitempty"`
	NextAt     string           `json:"next_at,omitempty"`
	Generated  bool             `json:"generated,omitempty"`
	Recent     []ProcessLogLine `json:"recent,omitempty"`
}

// ProcessLogLine is one line of a process's recent activity.
type ProcessLogLine struct {
	At      string `json:"at"`
	Outcome string `json:"outcome"`
	Detail  string `json:"detail,omitempty"`
}

// ToolSummary describes one tool for the "list_tools" response.
type ToolSummary struct {
	Plugin      string `json:"plugin"`
	Name        string `json:"name"`
	Description string `json:"description"`
	// InputSchema is the tool's JSON Schema for its arguments, as the tool
	// declares it. Additive/optional field.
	InputSchema json.RawMessage `json:"input_schema,omitempty"`
}

// PluginStatus describes one plugin for the "plugins_list" / "plugins_reload"
// responses. Source is "builtin" or "user". A loaded plugin carries its
// advertised tool names; a user plugin that failed to load carries Loaded=false
// and the skip reason in Error.
type PluginStatus struct {
	Name   string   `json:"name"`
	Source string   `json:"source"`
	Loaded bool     `json:"loaded"`
	Tools  []string `json:"tools,omitempty"`
	Error  string   `json:"error,omitempty"`

	// Disabled marks a plugin the operator switched off in [plugins].disabled
	// rather than one that failed to load — the difference between a decision
	// and a fault, which a roster must not blur. Additive and optional; a client
	// that does not know it sees an unloaded plugin with a reason in Error.
	Disabled bool `json:"disabled,omitempty"`
}

// SandboxedToolStatus describes one sandboxed tool for the "tools_list" /
// "tools_reload" responses (spec/contracts/toolvm.md).
//
// A tool that failed to load carries Loaded=false and the reason in Error, and
// that is the point of the message: §6.3 promises a loud failure rather than a
// tool that half-works, and this is where an operator reads it. Capabilities is
// the *resolved* grant — what the tool actually runs with, never what its
// manifest asked for.
// CapabilityState is the generated tier's capability picture: what is in force,
// and what the agent has asked for.
//
// One payload rather than two calls because the two are read together — a pending
// request is only meaningful against the ceiling it wants to widen.
type CapabilityState struct {
	Grants   []CapabilityGrantInfo   `json:"grants"`
	Requests []CapabilityRequestInfo `json:"requests"`
}

// CapabilityGrantInfo is one grant in force. Source is `default` (derived from
// [workspace].root), `config` (from nine.toml) or `approved` (conferred by an
// operator answering a request) — reported so an operator can see which reach came
// from the file and which from a decision.
type CapabilityGrantInfo struct {
	ID         string `json:"id"`
	Source     string `json:"source"`
	Capability string `json:"capability"`
	Params     string `json:"params,omitempty"`
	RequestID  string `json:"request_id,omitempty"`
	CreatedAt  string `json:"created_at"`
}

// CapabilityRequestInfo is one request the agent made for a capability the ceiling
// does not permit.
type CapabilityRequestInfo struct {
	ID         string `json:"id"`
	AgentID    string `json:"agent_id"`
	ToolName   string `json:"tool_name,omitempty"`
	Capability string `json:"capability"`
	Params     string `json:"params,omitempty"`
	Reason     string `json:"reason,omitempty"`
	Status     string `json:"status"`
	CreatedAt  string `json:"created_at"`
	DecidedAt  string `json:"decided_at,omitempty"`
}

type SandboxedToolStatus struct {
	Name   string `json:"name"`
	Kind   string `json:"kind,omitempty"`
	Loaded bool   `json:"loaded"`
	// Generated marks a tool Nine wrote itself (the removed sandboxed tier (adr/modular_nine.md 9.10)§5.2)
	// rather than one an operator installed from a file. It has no ManifestPath —
	// its code lives in the store — so the roster names the provenance directly.
	Generated    bool   `json:"generated,omitempty"`
	Capabilities string `json:"capabilities,omitempty"`
	Description  string `json:"description,omitempty"`
	ManifestPath string `json:"manifest_path,omitempty"`
	Error        string `json:"error,omitempty"`
	// Timeout is this tool's per-call deadline, as a duration string, set only
	// when `[tool.<name>] timeout` overrides the global one. Empty means it
	// inherits `[tools] timeout` — reported rather than inferred, because the
	// deadline is the only CPU bound the host has and an operator checking it
	// should not have to cross-reference two tables. Additive/optional field.
	Timeout string `json:"timeout,omitempty"`
	// Deps is the external npm packages a generated tool's bundle carries, as
	// "name@version" entries (the removed sandboxed tier (adr/modular_nine.md 9.10)§4.4). Empty for a tool with
	// no external dependencies — the common case. Additive/optional field.
	Deps []string `json:"deps,omitempty"`
}

// SubAgentInfo describes one currently-running sub-agent.
type SubAgentInfo struct {
	ID          string `json:"id"`
	Description string `json:"description"`
	Role        string `json:"role,omitempty"` // resolved leaf role the sub-agent runs
}

// AgentInfo describes one active conversation in a StatusInfo response.
type AgentInfo struct {
	ID       string `json:"id"`
	Name     string `json:"name,omitempty"`
	Role     string `json:"role,omitempty"` // resolved role the session runs
	PlanMode string `json:"plan_mode,omitempty"`
}

// QueueStat is the shared LLM queue's load, surfaced in daemon status.
type QueueStat struct {
	Pending       int `json:"pending"`        // requests waiting for a slot
	Inflight      int `json:"inflight"`       // requests executing now
	MaxConcurrent int `json:"max_concurrent"` // slot limit
}

// SelfModelEntry is one key of the self-model (the self_model query): a
// self/ key that rides in every turn's self-model block, and what it holds.
type SelfModelEntry struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// StatusInfo is the payload returned by the "status" protocol message.
type StatusInfo struct {
	Agents    []AgentInfo    `json:"agents"`
	SubAgents []SubAgentInfo `json:"sub_agents,omitempty"`
	Plugins   []string       `json:"plugins"`
	Uptime    string         `json:"uptime"`
	LLMQueue  *QueueStat     `json:"llm_queue,omitempty"`
	// MaxRunning is [processes] max_running, the cap on running processes.
	MaxRunning int `json:"max_running,omitempty"`
	// Provider and Model are the LLM the daemon calls, overrides applied.
	Provider string `json:"provider,omitempty"`
	Model    string `json:"model,omitempty"`
	// InstanceName is the daemon's display name for this instance.
	InstanceName string `json:"instance_name,omitempty"`
}

// SkillInfo describes one skill for the "list_skills" response. Source is
// "builtin" (seeded from the binary), "user" (seeded from [skills].user_dir) or
// "agent" (written by Nine itself).
type SkillInfo struct {
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Tags        []string `json:"tags"`
	Source      string   `json:"source"`
}

// SkillDetail is the "skill_get" reply: a skill with its Markdown body.
type SkillDetail struct {
	SkillInfo
	Content string `json:"content"`
}

// BackupResult is the "backup" reply. Path is a temporary file the caller
// streams and then removes with its directory; Name is the file name to offer.
// Files and Skipped count the workspace entries an archive holds and left out.
type BackupResult struct {
	Path    string `json:"path"`
	Name    string `json:"name"`
	Bytes   int64  `json:"bytes"`
	Files   int    `json:"files,omitempty"`
	Skipped int    `json:"skipped,omitempty"`
}

// BackupWorkspace is the "backup" Text that includes the workspace.
const BackupWorkspace = "workspace"

// NewBackupMsg asks the daemon to write a snapshot; withWorkspace adds the
// workspace, making a .tar.gz.
func NewBackupMsg(withWorkspace bool) Msg {
	m := Msg{Type: TypeBackup}
	if withWorkspace {
		m.Text = BackupWorkspace
	}
	return m
}

// Workspace actions (the "workspace" Text).
const (
	WorkspaceList   = "list"
	WorkspaceRead   = "read"
	WorkspaceWrite  = "write"
	WorkspaceDelete = "delete"
)

// MaxWorkspaceFileBytes bounds a file read or written through the workspace
// message: its content travels base64 in one wire line (MaxLineBytes).
const MaxWorkspaceFileBytes = 32 << 20

// WorkspaceActions are the actions the "workspace" message takes.
var WorkspaceActions = []string{WorkspaceList, WorkspaceRead, WorkspaceWrite, WorkspaceDelete}

// WorkspaceArgs are a workspace operation's arguments. Path is relative to the
// workspace root; "" is the root itself for list. Content is the file a write
// stores (base64 in JSON). IfVersion, when set, makes a write or delete fail
// unless the file is still the version the caller read.
type WorkspaceArgs struct {
	Path      string `json:"path,omitempty"`
	Content   []byte `json:"content,omitempty"`
	IfVersion string `json:"if_version,omitempty"`
}

// WorkspaceEntry is one file or directory of the workspace. Version changes
// whenever the file does. Trashed names the trash entry an overwrite or delete
// moved the old file to.
type WorkspaceEntry struct {
	Name     string `json:"name"`
	Path     string `json:"path"`
	Dir      bool   `json:"dir,omitempty"`
	Bytes    int64  `json:"bytes"`
	Modified string `json:"modified"`
	Version  string `json:"version,omitempty"`
	Trashed  string `json:"trashed,omitempty"`
}

// WorkspaceListing is one directory's entries, directories first.
type WorkspaceListing struct {
	Path    string           `json:"path"`
	Entries []WorkspaceEntry `json:"entries"`
}

// WorkspaceFile is a file with its content (base64 in JSON).
type WorkspaceFile struct {
	WorkspaceEntry
	Content []byte `json:"content"`
}

// NewWorkspaceMsg asks for a workspace operation.
func NewWorkspaceMsg(action string, args WorkspaceArgs) Msg {
	raw, _ := json.Marshal(args)
	return Msg{Type: TypeWorkspace, Text: action, ToolInput: raw}
}

// Database actions (the "database" Text).
const (
	DatabaseTables = "tables"
	DatabaseRows   = "rows"
	DatabaseInsert = "insert"
	DatabaseUpdate = "update"
	DatabaseDelete = "delete"
	DatabaseRun    = "run"
)

// DatabaseActions are the actions the "database" message takes.
var DatabaseActions = []string{DatabaseTables, DatabaseRows, DatabaseInsert, DatabaseUpdate, DatabaseDelete, DatabaseRun}

// DatabaseArgs are a database operation's arguments: the table and a page of it
// for rows; the table, a row's rowid and column values for insert, update and
// delete; a statement and its parameters for run.
type DatabaseArgs struct {
	Table  string         `json:"table,omitempty"`
	Offset int            `json:"offset,omitempty"`
	Limit  int            `json:"limit,omitempty"`
	RowID  int64          `json:"rowid,omitempty"`
	Values map[string]any `json:"values,omitempty"`
	SQL    string         `json:"sql,omitempty"`
	Args   []any          `json:"args,omitempty"`
}

// NewDatabaseMsg asks for a database operation.
func NewDatabaseMsg(action string, args DatabaseArgs) Msg {
	raw, _ := json.Marshal(args)
	return Msg{Type: TypeDatabase, Text: action, ToolInput: raw}
}

// NewMemoryGetMsg asks for one key of the key-value memory, with its value.
func NewMemoryGetMsg(key string) Msg {
	return Msg{Type: TypeMemoryGet, Text: key}
}

// NewMemorySetMsg sets one key of the key-value memory (operator REST only).
func NewMemorySetMsg(key, value string) Msg {
	raw, _ := json.Marshal(map[string]any{"key": key, "value": value})
	return Msg{Type: TypeMemorySet, Text: string(raw)}
}

// NewMemoryDeleteMsg deletes one key of the key-value memory (operator REST only).
func NewMemoryDeleteMsg(key string) Msg {
	return Msg{Type: TypeMemoryDelete, Text: key}
}

// MemoryEntry is one key of the key-value memory, as memory_list lists it:
// its size and when it last changed, not its value.
type MemoryEntry struct {
	Key       string `json:"key"`
	Bytes     int    `json:"bytes"`
	UpdatedAt string `json:"updated_at,omitempty"`
}

// MemoryValue is one key of the key-value memory with its value (memory_get).
type MemoryValue struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// NewSkillGetMsg asks for one skill with its body.
func NewSkillGetMsg(name string) Msg {
	return Msg{Type: TypeSkillGet, Text: name}
}

// NewSkillCreateMsg writes a new skill (operator REST only, adr/agents-concept.md
// A8, Q23 — the model's skill_write calls the same store layer).
func NewSkillCreateMsg(name, description string, tags []string, content string) Msg {
	raw, _ := json.Marshal(map[string]any{
		"name": name, "description": description, "tags": tags, "content": content,
	})
	return Msg{Type: TypeSkillCreate, Text: string(raw)}
}

// NewSkillUpdateMsg patches one skill; the patch carries the JSON fields to change.
func NewSkillUpdateMsg(name string, patch map[string]any) Msg {
	raw, _ := json.Marshal(patch)
	return Msg{Type: TypeSkillUpdate, ID: name, Text: string(raw)}
}

// NewSkillDeleteMsg deletes one skill by name.
func NewSkillDeleteMsg(name string) Msg {
	return Msg{Type: TypeSkillDelete, ID: name}
}

// GoalCreateResult is the "goal_create" reply. Goal is the stored row, as a
// raw object so the wire does not depend on the store's Go type. PursueSession
// says what happened to the goal's background session: "spawned", or
// "limit_reached" when the daemon is at its goal-session cap (the goal is
// recorded either way), or "none" for a sub-goal, which gets no session.
type GoalCreateResult struct {
	Goal          json.RawMessage `json:"goal"`
	PursueSession string          `json:"pursue_session"`
}

// GoalDeleteResult is the "goal_delete" reply. Deleted lists every goal id
// removed — the goal itself and its sub-goals. SessionStopped reports whether a
// running pursue session was stopped; its transcript and journal are kept.
type GoalDeleteResult struct {
	Deleted        []string `json:"deleted"`
	SessionStopped bool     `json:"session_stopped"`
}

// JournalEvent is one row of a session's event journal for the
// "session_events" response (spec/contracts/event-journal.md). Payload is the
// type-specific body exactly as journaled.
type JournalEvent struct {
	Seq          int64           `json:"seq"`
	AgentID      string          `json:"agent_id"`
	Turn         int             `json:"turn"`
	SpanID       string          `json:"span_id"`
	ParentSpanID string          `json:"parent_span_id,omitempty"`
	Type         string          `json:"type"`
	TS           time.Time       `json:"ts"`
	Payload      json.RawMessage `json:"payload,omitempty"`
}

// StatusJournalReset marks a journal_follow reply whose requested position
// could not be honoured: the events after it were scrubbed, or are more than a
// follower may replay. The feed starts from now instead, and the client
// reloads what it shows rather than trusting it to be complete.
const StatusJournalReset = "reset"

// PendingQuestion is one ask_human question still waiting for an answer, for
// the "list_human_requests" response.
type PendingQuestion struct {
	ID        string    `json:"id"`
	AgentID   string    `json:"agent_id"`
	Question  string    `json:"question"`
	Options   []string  `json:"options,omitempty"`
	CreatedAt string    `json:"created_at"`
	ExpiresAt time.Time `json:"expires_at"`
}

// --- Client → daemon request constructors ---

// NewQueryMsg builds a request consisting of only a Type field — used for
// "new_conversation", "status", "list_goals",
// "list_workflows", "list_tools", "plugins_list", "plugins_reload",
// "tools_list", and "tools_reload".
func NewQueryMsg(msgType MsgType) Msg { return Msg{Type: msgType} }

// NewAttachMsg requests reattachment to an existing conversation.
func NewAttachMsg(agentID string) Msg {
	return Msg{Type: TypeAttach, AgentID: agentID}
}

// NewContextMsg requests a breakdown of a session's assembled context. The
// daemon replies with a "context" text message carrying a JSON ninectx.Report.
// It performs no LLM call.
func NewContextMsg(agentID string) Msg {
	return Msg{Type: TypeContext, AgentID: agentID}
}

// NewUserTurnMsg sends a user message to agentID.
func NewUserTurnMsg(agentID, text string) Msg {
	return Msg{Type: TypeUserTurn, AgentID: agentID, Text: text}
}

// NewWorkflowStopMsg requests cancellation of workflow id.
func NewWorkflowStopMsg(id string) Msg {
	return Msg{Type: TypeWorkflowStop, Text: id}
}

// NewWorkflowFailMsg requests marking workflow(s) as failed; text is a
// workflow ID or "--all".
func NewWorkflowFailMsg(text string) Msg {
	return Msg{Type: TypeWorkflowFail, Text: text}
}

// MaxConversationName is the longest display name a conversation may be given,
// in characters.
const MaxConversationName = 80

// NewSessionRenameMsg gives a conversation the display name name, in place of
// the one inferred from its first message.
func NewSessionRenameMsg(agentID, name string) Msg {
	return Msg{Type: TypeSessionRename, AgentID: agentID, Name: name}
}

// NewSessionStopMsg requests termination of a session. Pass an agent ID to stop
// one session, or all=true to stop every active session.
func NewSessionStopMsg(agentID string, all bool) Msg {
	if all {
		return Msg{Type: TypeSessionStop, Text: "--all"}
	}
	return Msg{Type: TypeSessionStop, AgentID: agentID}
}

// NewSessionDeleteMsg requests erasure of a session: the conversation and
// everything keyed to it.
//
// Deliberately a separate message from session_stop rather than a flag on it.
// Stop ends a session and archives it — the transcript and the journal survive.
// Delete destroys them, and an operation that irreversibly removes history
// should not be reachable by mistyping a boolean.
func NewSessionDeleteMsg(agentID string) Msg {
	return Msg{Type: TypeSessionDelete, AgentID: agentID}
}

// NewSessionsListMsg asks for the session roster.
func NewSessionsListMsg() Msg { return Msg{Type: TypeSessionsList} }

// NewProcessShowMsg asks for one process in detail, with up to n recent
// activity lines.
func NewProcessShowMsg(id string, n int) Msg {
	return Msg{Type: TypeProcessShow, AgentID: id, Limit: n}
}

// NewToolVersionsMsg asks for a tool Nine wrote: its current version and the
// previous versions it keeps.
func NewToolVersionsMsg(name string) Msg {
	return Msg{Type: TypeToolVersions, ToolName: name}
}

// NewToolRestoreMsg asks the daemon to make version of a tool Nine wrote
// current again.
func NewToolRestoreMsg(name string, version int) Msg {
	return Msg{Type: TypeToolRestore, ToolName: name, Text: strconv.Itoa(version)}
}

// NewToolDeleteMsg asks the daemon to delete a tool Nine wrote.
func NewToolDeleteMsg(name string) Msg {
	return Msg{Type: TypeToolDelete, ToolName: name}
}

// NewProcessControlMsg starts or stops a process as the operator. action is
// "start" or "stop".
func NewProcessControlMsg(id, action string) Msg {
	return Msg{Type: TypeProcessControl, AgentID: id, Text: action}
}

// NewProcessSendMsg gives a live process a message from the operator as its
// next trigger.
func NewProcessSendMsg(id, text string) Msg {
	return Msg{Type: TypeProcessSend, AgentID: id, Text: text}
}

// NewProcessListMsg asks for the process roster.
func NewProcessListMsg() Msg { return Msg{Type: TypeProcessList} }

// Board operator verbs (adr/orchestrator-board.md §2.6): create/update/delete
// carry their payload as JSON in Text; get/delete carry the id in ID.
func NewBoardListMsg(status string) Msg { return Msg{Type: TypeBoardList, Text: status} }
func NewBoardGetMsg(id string) Msg       { return Msg{Type: TypeBoardGet, ID: id} }
func NewBoardCreateMsg(title, spec, role string, priority int, postedBy string) Msg {
	raw, _ := json.Marshal(map[string]any{"title": title, "spec": spec, "role": role, "priority": priority, "posted_by": postedBy})
	return Msg{Type: TypeBoardCreate, Text: string(raw)}
}
func NewBoardUpdateMsg(id string, patch map[string]any) Msg {
	raw, _ := json.Marshal(patch)
	return Msg{Type: TypeBoardUpdate, ID: id, Text: string(raw)}
}
func NewBoardDeleteMsg(id string) Msg { return Msg{Type: TypeBoardDelete, ID: id} }

// NewPluginInstallMsg builds a plugin_install from the plugin's files, each
// keyed by its path relative to the user-plugin dir (one <name>.toml manifest
// plus its entrypoint and any sidecars), values base64-encoded
// (adr/agents-concept.md A7 — operator-only, never a model tool).
func NewPluginInstallMsg(files map[string]string) Msg {
	raw, _ := json.Marshal(map[string]any{"files": files})
	return Msg{Type: TypePluginInstall, Text: string(raw)}
}

// Agent verbs (adr/agents-concept.md A5): stored agent definitions, composed and
// run through the daemon. Create/update carry their payload as JSON in Text;
// get/update/delete/run carry the agent id in ID.
func NewAgentListMsg() Msg                        { return Msg{Type: TypeAgentList} }
func NewAgentGetMsg(id string) Msg                { return Msg{Type: TypeAgentGet, ID: id} }
func NewAgentDeleteMsg(id string) Msg             { return Msg{Type: TypeAgentDelete, ID: id} }
func NewAgentRunMsg(id string, interactive bool) Msg {
	return Msg{Type: TypeAgentRun, ID: id, Interactive: interactive}
}

// NewAgentCreateMsg builds an agent_create from a definition.
func NewAgentCreateMsg(def AgentDefinition) Msg {
	raw, _ := json.Marshal(def)
	return Msg{Type: TypeAgentCreate, Text: string(raw)}
}

// NewAgentUpdateMsg builds an agent_update from a patch (field name → JSON value).
func NewAgentUpdateMsg(id string, patch map[string]any) Msg {
	raw, _ := json.Marshal(patch)
	return Msg{Type: TypeAgentUpdate, ID: id, Text: string(raw)}
}

func NewAgentExportMsg(id string) Msg { return Msg{Type: TypeAgentExport, ID: id} }
func NewAgentApproveMsg(id string) Msg {
	return Msg{Type: TypeAgentApprove, ID: id}
}

// NewAgentWorkerRegisterMsg announces an agent-worker child on its daemon
// socket connection: the agent id it runs as, its resolved leaf role, the
// spawning session's agent id, and its pid for the daemon's pid registry.
func NewAgentWorkerRegisterMsg(agentID, role, parentID string, pid int) Msg {
	return Msg{Type: TypeAgentWorkerRegister, AgentID: agentID, Role: role, ParentID: parentID, Pid: pid}
}

// NewWorkerTaskMsg delivers one run to an agent-worker child: the board task
// id, the assembled system prompt, the task as the user turn, and the role.
func NewWorkerTaskMsg(agentID, taskID, system, task, role string) Msg {
	return Msg{Type: TypeWorkerTask, AgentID: agentID, ID: taskID, System: system, Text: task, Role: role}
}

// NewWorkerEventMsg wraps one progress/journal event for worker_event. The
// daemon forces agent_id from the connection's register binding onto the
// event before journaling it.
func NewWorkerEventMsg(ev Msg) Msg {
	data, err := json.Marshal(ev)
	if err != nil {
		data = nil
	}
	return Msg{Type: TypeWorkerEvent, Event: json.RawMessage(data)}
}

// NewWorkerResultMsg delivers an agent-worker child's final answer: the board
// task id, the result text, and the outcome status ("done" | "failed" |
// "timed_out").
func NewWorkerResultMsg(agentID, taskID, result, status string) Msg {
	return Msg{Type: TypeWorkerResult, AgentID: agentID, ID: taskID, Text: result, Status: status}
}

// NewWorkerTokenMsg mints a scoped bearer token; TimeoutSeconds is the ttl.
func NewWorkerTokenMsg(agentID, role string, ttlSeconds int) Msg {
	return Msg{Type: TypeWorkerToken, AgentID: agentID, Role: role, TimeoutSeconds: ttlSeconds}
}

// NewWorkerTokenValidateMsg checks one raw token; Text carries it.
func NewWorkerTokenValidateMsg(raw string) Msg {
	return Msg{Type: TypeWorkerTokenValidate, Text: raw}
}

// NewWorkerAskMsg raises a human question from an agent-worker child.
func NewWorkerAskMsg(question string, options []string, parentID string) Msg {
	return Msg{Type: TypeWorkerAsk, Question: question, Options: options, ParentID: parentID}
}

// NewWorkerAnswerMsg resolves a worker_ask.
func NewWorkerAnswerMsg(requestID, answer string) Msg {
	return Msg{Type: TypeWorkerAnswer, RequestID: requestID, Answer: answer}
}

// NewIndexTurnMsg hands one completed turn to the daemon's indexer; text is
// JSON {seq, result}.
func NewIndexTurnMsg(agentID string, payload json.RawMessage) Msg {
	return Msg{Type: TypeIndexTurn, AgentID: agentID, Text: string(payload)}
}

// NewSupervisorEventMsg forwards one journaled supervisor event (kind +
// payload) from a `nine supervisor-worker` child; after carries the journal
// seq so the daemon-side reaction can dedup at-least-once redelivery.
func NewSupervisorEventMsg(seq int64, agentID, kind, payload string) Msg {
	body, _ := json.Marshal(map[string]string{"kind": kind, "payload": payload})
	return Msg{Type: TypeSupervisorEvent, AgentID: agentID, After: seq, Text: string(body)}
}

// NewAgentImportMsg builds an agent_import from a bundle's raw tar bytes.
func NewAgentImportMsg(tarBytes []byte) Msg {
	raw, _ := json.Marshal(AgentImportRequest{TarBase64: base64.StdEncoding.EncodeToString(tarBytes)})
	return Msg{Type: TypeAgentImport, Text: string(raw)}
}

// NewRolesListMsg asks for the role registry (adr/orchestrator-board.md §2.2.1).
func NewRolesListMsg() Msg { return Msg{Type: TypeRolesList} }

// RoleInfo is one role over the wire, for roles_list.
type RoleInfo struct {
	Name        string   `json:"name"`
	Description string   `json:"description,omitempty"`
	AllTools    bool     `json:"all_tools"`
	Tools       []string `json:"tools,omitempty"`
	Delegates   bool     `json:"delegates"`
	Leaf        bool     `json:"leaf"`
	// The remaining structural flags, exposed so the Builder UI can edit a
	// role without losing them (adr/agents-concept.md A8, Q23).
	SpawnsGoals bool `json:"spawns_goals"`
	Persists    bool `json:"persists"`
	Interactive bool `json:"interactive"`
}

// NewToolCallMsg invokes one tool once, for testing.
//
// Distinct from plugin_call: this returns the *whole* envelope, including a
// `continue` a resumable tool produced, and it runs against scratch state unless
// liveState is set — testing a tool must not be able to overwrite the cursor of
// a live standing run.
func NewToolCallMsg(tool string, args json.RawMessage, liveState bool) Msg {
	m := Msg{Type: TypeToolCall, ToolName: tool, ToolInput: args}
	if liveState {
		m.Text = "--live-state"
	}
	return m
}

// NewPluginCallMsg invokes a tool directly, bypassing the LLM agent. Despite
// the name it is not plugin-only: the daemon resolves the name against the
// core-intercepted tools (memory/file/skill/doc) first, then the plugin roster.
func NewPluginCallMsg(tool string, args json.RawMessage) Msg {
	return Msg{Type: TypePluginCall, ToolName: tool, ToolInput: args}
}

// NewToolCallTokenMsg is NewToolCallMsg carrying a scoped worker token, for
// llm_complete from a token-authenticated non-worker caller (P2 external).
func NewToolCallTokenMsg(tool string, args json.RawMessage, token string) Msg {
	return Msg{Type: TypeToolCall, ToolName: tool, ToolInput: args, Token: token}
}

// NewGoalCreateMsg creates a goal on the operator's behalf. parentID names a
// parent goal for a sub-goal and is empty for a top-level goal; schedule makes
// a top-level goal recurring and is empty otherwise.
func NewGoalCreateMsg(description, parentID, schedule string) Msg {
	return Msg{Type: TypeGoalCreate, Text: description, ID: parentID, Schedule: schedule}
}

// NewGoalDeleteMsg deletes a goal and its sub-goals and stops its session.
func NewGoalDeleteMsg(id string) Msg {
	return Msg{Type: TypeGoalDelete, Text: id}
}

// NewGoalSetStatusMsg sets a goal's status as the operator.
func NewGoalSetStatusMsg(id, status string) Msg {
	return Msg{Type: TypeGoalSetStatus, ID: id, Text: status}
}

// GoalStatuses are the statuses a goal may have. A process bound to a goal
// runs while it is active (docs/processes.md).
var GoalStatuses = []string{"active", "paused", "done", "archived"}

// NewSessionHistoryMsg asks for a session's transcript.
func NewSessionHistoryMsg(agentID string) Msg {
	return Msg{Type: TypeSessionHistory, AgentID: agentID}
}

// NewSessionEventsMsg asks for a session's journal; see Msg.Turn for turn.
func NewSessionEventsMsg(agentID string, turn int) Msg {
	return Msg{Type: TypeSessionEvents, AgentID: agentID, Turn: turn}
}

// NewWatchMsg asks to follow a session's progress events.
func NewWatchMsg(agentID string) Msg {
	return Msg{Type: TypeWatch, AgentID: agentID}
}

// NewTurnCancelMsg asks to cancel the turn agentID is running.
func NewTurnCancelMsg(agentID string) Msg {
	return Msg{Type: TypeTurnCancel, AgentID: agentID}
}

// NewJournalFollowMsg asks to follow the journal after seq after; 0 starts from
// now, with up to tail earlier events first.
func NewJournalFollowMsg(after int64, tail int) Msg {
	return Msg{Type: TypeJournalFollow, After: after, Limit: tail}
}

// --- Daemon → client response constructors ---

// NewErrorMsg builds a generic error response.
func NewErrorMsg(text string) Msg {
	return Msg{Type: TypeError, Text: text}
}

// NewAgentErrorMsg builds an error response scoped to one conversation.
func NewAgentErrorMsg(agentID, text string) Msg {
	return Msg{Type: TypeError, AgentID: agentID, Text: text}
}

// NewConversationIDMsg announces a newly created conversation.
func NewConversationIDMsg(id string) Msg {
	return Msg{Type: TypeConversationID, ID: id}
}

// NewOKMsg acknowledges a successful attach.
func NewOKMsg(agentID, name string) Msg {
	return Msg{Type: TypeOK, AgentID: agentID, Name: name}
}

// NewOKMsgWithReplay acknowledges a successful attach and includes recent
// session events and the last completed response for a client to replay.
func NewOKMsgWithReplay(agentID, name string, replay []Msg, pendingResponse string) Msg {
	return Msg{
		Type:            TypeOK,
		AgentID:         agentID,
		Name:            name,
		ReplayEvents:    replay,
		PendingResponse: pendingResponse,
	}
}

// AttachResult is returned by Client.Attach. It carries the resolved agent ID,
// display name, and any session events that occurred while no client was
// connected (replay) plus the last completed response. History, when present,
// is the full prior transcript for the client to render on reattach.
type AttachResult struct {
	AgentID         string
	Name            string
	InstanceName    string
	Role            string
	ReplayEvents    []Msg
	PendingResponse string
	History         []Msg
}

// NewHistoryUserMsg marks a past user prompt in an attach transcript. It is
// distinct from "user_turn" (client → daemon) so the client can tell a
// replayed prompt from a live one.
func NewHistoryUserMsg(agentID, text string) Msg {
	return Msg{Type: TypeHistoryUser, AgentID: agentID, Text: text}
}

// NewHistoryErrorMsg is a replayed turn that ended in an error instead of a
// reply: a transcript entry, not a live error, so a client replaying it does
// not take it for one.
func NewHistoryErrorMsg(agentID, text string) Msg {
	return Msg{Type: TypeHistoryError, AgentID: agentID, Text: text}
}

// NewTextMsg builds a response carrying msgType and a text/JSON payload —
// used for "status", "list_goals", "list_workflows",
// "list_tools", "plugin_call", "workflow_stop", and "workflow_fail" responses.
func NewTextMsg(msgType MsgType, text string) Msg {
	return Msg{Type: msgType, Text: text}
}

// NewSetNameMsg announces the inferred display name for a conversation.
func NewSetNameMsg(agentID, name string) Msg {
	return Msg{Type: TypeSetName, AgentID: agentID, Name: name}
}

// NewSetInstanceNameMsg announces the daemon's display name (instance name),
// broadcast to active sessions when it is resolved or updated asynchronously.
func NewSetInstanceNameMsg(name string) Msg {
	return Msg{Type: TypeSetInstanceName, InstanceName: name}
}

// NewResponseMsg carries the assistant's final reply for a turn.
func NewResponseMsg(agentID, text string) Msg {
	return Msg{Type: TypeResponse, AgentID: agentID, Text: text}
}

// NewDoneMsg signals that a turn has completed.
func NewDoneMsg(agentID string) Msg {
	return Msg{Type: TypeDone, AgentID: agentID}
}

// --- Streaming progress constructors (session worker) ---

// NewToolStartMsg announces that a tool call has started.
func NewToolStartMsg(agentID, toolName, toolDisplayName, backend string, toolInput json.RawMessage) Msg {
	return Msg{
		Type:            TypeToolStart,
		AgentID:         agentID,
		ToolName:        toolName,
		ToolDisplayName: toolDisplayName,
		Backend:         backend,
		ToolInput:       toolInput,
		Timestamp:       time.Now().UnixMilli(),
	}
}

// NewToolEndMsg announces that a tool call has finished.
func NewToolEndMsg(agentID, toolName, toolDisplayName, backend string, toolInput json.RawMessage, toolOutput string) Msg {
	return Msg{
		Type:            TypeToolEnd,
		AgentID:         agentID,
		ToolName:        toolName,
		ToolDisplayName: toolDisplayName,
		Backend:         backend,
		ToolInput:       toolInput,
		ToolOutput:      toolOutput,
		Timestamp:       time.Now().UnixMilli(),
	}
}

// NewContextUpdateMsg reports updated context-window usage.
func NewContextUpdateMsg(agentID string, used, budget int) Msg {
	return Msg{
		Type:          TypeContextUpdate,
		AgentID:       agentID,
		ContextUsed:   used,
		ContextBudget: budget,
	}
}

// NewResponseChunkMsg carries one streamed token of the assistant's reply.
func NewResponseChunkMsg(agentID, text string) Msg {
	return Msg{
		Type:      TypeResponseChunk,
		AgentID:   agentID,
		Text:      text,
		Timestamp: time.Now().UnixMilli(),
	}
}

// NewThinkingChunkMsg carries one streamed reasoning ("thinking") token. Like
// response_chunk it is ephemeral — a live trace, never journaled.
func NewThinkingChunkMsg(agentID, text string) Msg {
	return Msg{
		Type:      TypeThinkingChunk,
		AgentID:   agentID,
		Text:      text,
		Timestamp: time.Now().UnixMilli(),
	}
}

// NewSubAgentStartMsg announces that a sub-agent was spawned to work on task.
// role is the sub-agent's resolved leaf role (e.g. "software-dev"), shown in
// a client so the user can see which kind of agent is doing the work.
func NewSubAgentStartMsg(agentID, subAgentID, task, role string) Msg {
	return Msg{
		Type:       TypeSubAgentStart,
		AgentID:    agentID,
		SubAgentID: subAgentID,
		Text:       task,
		Role:       role,
		Timestamp:  time.Now().UnixMilli(),
	}
}

// NewSubAgentEndMsg announces that a sub-agent finished working on task.
// status is "done", "failed", or "timed_out"; role is its resolved leaf role.
func NewSubAgentEndMsg(agentID, subAgentID, task, status, role string) Msg {
	return Msg{
		Type:       TypeSubAgentEnd,
		AgentID:    agentID,
		SubAgentID: subAgentID,
		Text:       task,
		Status:     status,
		Role:       role,
		Timestamp:  time.Now().UnixMilli(),
	}
}

// NewHumanInputRequiredMsg announces that the agent is blocked waiting for
// human input. Delivered on the owning session's progress stream; agentID is
// that session, even when a sub-agent of it is the one asking (origin names
// the sub-agent then, and is empty otherwise).
func NewHumanInputRequiredMsg(agentID, requestID, question string, options []string, timeoutSeconds int, origin string) Msg {
	return Msg{
		Type:           TypeHumanInputRequired,
		AgentID:        agentID,
		RequestID:      requestID,
		Question:       question,
		Options:        options,
		TimeoutSeconds: timeoutSeconds,
		Origin:         origin,
		Timestamp:      time.Now().UnixMilli(),
	}
}

// NewHumanInputAnswerMsg carries a human's answer back to the daemon. It is a
// top-level message, not a turn — the daemon routes it to the waiting
// ask_human call and does not start a new agent loop.
func NewHumanInputAnswerMsg(agentID, requestID, answer string) Msg {
	return Msg{
		Type:      TypeHumanInputAnswer,
		AgentID:   agentID,
		RequestID: requestID,
		Answer:    answer,
	}
}

// NewGrantsDecideMsg settles a capability request, or revokes a grant in force.
// action is "approve", "deny" or "revoke"; id names a request for the first two
// and a grant for the third.
func NewGrantsDecideMsg(id, action string) Msg {
	return Msg{
		Type:      TypeGrantsDecide,
		RequestID: id,
		Text:      action,
	}
}

// NewThinkingMsg announces the start of an inner-loop LLM call. llmCallN is
// 1-based: 1 on the first call of a turn, 2 on the second, and so on. think
// reports whether this call will stream reasoning — false means the model was
// asked not to think, or can't.
func NewThinkingMsg(agentID string, llmCallN int, think bool) Msg {
	return Msg{
		Type:     TypeThinking,
		AgentID:  agentID,
		LLMCallN: llmCallN,
		Think:    think,
	}
}

// NewPlanStartMsg announces that the no-tool request-analysis (planning) pass
// has begun — the graceful-degradation substitute for native thinking on models
// that lack it. Surfaced to a client like thinking; ephemeral, never journaled.
func NewPlanStartMsg(agentID string) Msg {
	return Msg{Type: TypePlanStart, AgentID: agentID, Timestamp: time.Now().UnixMilli()}
}

// NewStageMsg announces that the turn entered a named waiting phase — memory
// recall, context assembly, a queue wait, or waiting on the model's first
// token. It fills the dead air before reasoning starts. An empty label clears
// the current phase. Ephemeral, never journaled; clients that don't recognise
// it ignore it.
func NewStageMsg(agentID, label string) Msg {
	return Msg{Type: TypeStage, AgentID: agentID, Text: label, Timestamp: time.Now().UnixMilli()}
}

// NewPlanEndMsg announces that the request-analysis pass has finished.
func NewPlanEndMsg(agentID string) Msg {
	return Msg{Type: TypePlanEnd, AgentID: agentID, Timestamp: time.Now().UnixMilli()}
}

// NewNoticeMsg carries a session-level notice for the user — e.g. a capability
// downgrade (native thinking unavailable, planning pass used instead).
// Informational and ephemeral; never journaled. Distinct from the user
// notification tool (RegisterNotifyUser), which is a durable, model-invoked feed.
func NewNoticeMsg(agentID, text string) Msg {
	return Msg{Type: TypeNotice, AgentID: agentID, Text: text, Timestamp: time.Now().UnixMilli()}
}

// ToProgressEvent converts a streaming Msg ("tool_start", "tool_end",
// "context_update", "response_chunk", "thinking_chunk", "set_name",
// "sub_agent_start", "sub_agent_end") into a ProgressEvent for a client.
// ok is false for message types that aren't progress events.
func (m Msg) ToProgressEvent() (ProgressEvent, bool) {
	switch m.Type {
	case TypeToolStart, TypeToolEnd:
		at := time.Now()
		if m.Timestamp > 0 {
			at = time.UnixMilli(m.Timestamp)
		}
		return ProgressEvent{
			Type:            m.Type,
			ToolName:        m.ToolName,
			ToolDisplayName: m.ToolDisplayName,
			ToolInput:       m.ToolInput,
			ToolOutput:      m.ToolOutput,
			Backend:         m.Backend,
			SubAgentID:      m.SubAgentID,
			Role:            m.Role,
			At:              at,
		}, true
	case TypeContextUpdate:
		return ProgressEvent{
			Type:          m.Type,
			ContextUsed:   m.ContextUsed,
			ContextBudget: m.ContextBudget,
		}, true
	case TypeResponseChunk, TypeThinkingChunk:
		return ProgressEvent{Type: m.Type, Text: m.Text}, true
	case TypeSetName:
		return ProgressEvent{Type: m.Type, Text: m.Name}, true
	case TypeSetInstanceName:
		return ProgressEvent{Type: m.Type, Text: m.InstanceName}, true
	case TypeSubAgentStart, TypeSubAgentEnd:
		at := time.Now()
		if m.Timestamp > 0 {
			at = time.UnixMilli(m.Timestamp)
		}
		return ProgressEvent{
			Type:       m.Type,
			SubAgentID: m.SubAgentID,
			Text:       m.Text,
			Status:     m.Status,
			Role:       m.Role,
			At:         at,
		}, true
	case TypeThinking:
		return ProgressEvent{Type: m.Type, LLMCallN: m.LLMCallN, Think: m.Think}, true
	case TypePlanStart, TypePlanEnd:
		return ProgressEvent{Type: m.Type}, true
	case TypeNotice, TypeStage:
		return ProgressEvent{Type: m.Type, Text: m.Text}, true
	case TypeHumanInputRequired:
		return ProgressEvent{
			Type: m.Type,
			HumanRequest: &HumanRequest{
				RequestID:      m.RequestID,
				Question:       m.Question,
				Options:        m.Options,
				TimeoutSeconds: m.TimeoutSeconds,
				Origin:         m.Origin,
			},
		}, true
	default:
		return ProgressEvent{}, false
	}
}

// NewSetPlanModeMsg builds a set_plan_mode command; the new mode rides in Text.
func NewSetPlanModeMsg(agentID, mode string) Msg {
	return Msg{Type: TypeSetPlanMode, AgentID: agentID, Text: mode}
}
