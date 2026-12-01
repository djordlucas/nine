package protocol

import (
	"encoding/json"
	"fmt"
)

// This file is F2 step 3 for the client→daemon half: each request a client can
// send has its own struct with only the fields that request carries, instead of
// handlers reaching into a 29-field union and knowing by convention which of
// them are populated.
//
// The wire is unchanged. R-PROTO.1 requires "one flat object with a `type`
// discriminator … not a tagged union per direction", and that is a statement
// about the bytes: a Request marshals to exactly the flat Msg it came from. The
// union stays the transport; it stops being the thing handlers program against.
//
// That distinction is why this is not a breaking change. There is no version
// negotiation on this protocol, so a nested payload would strand any client
// built against an older daemon, and buy nothing the typed structs do not
// already give.

// Request is a decoded client→daemon message. The concrete types below are the
// full set; a type switch over them is exhaustive by construction, where a
// switch over MsgType was exhaustive only by inspection.
type Request interface {
	// Type reports the wire type this request decodes from.
	Type() MsgType
}

// --- the requests ---

// NewConversationReq opens a fresh conversation. Interactive marks it
// HITL-eligible; the web UI's conversations set it.
type NewConversationReq struct {
	Interactive bool
	// Role names the agent the new conversation runs as (adr/orchestrator-board.md
	// §2.5); empty is the default, orchestrator.
	Role string
}

// AttachReq reconnects to an existing conversation.
type AttachReq struct{ AgentID string }

// UserTurnReq sends a message. ForceThink is the /think escape hatch.
type UserTurnReq struct {
	AgentID    string
	Text       string
	ForceThink bool
}

// SetPlanModeReq changes a session's reasoning mode live.
type SetPlanModeReq struct {
	AgentID string
	Mode    string // off | plan-only | always
}

// ContextReq asks for a session's assembled-context breakdown.
type ContextReq struct{ AgentID string }

// SessionStopReq terminates one session, or all of them.
type SessionStopReq struct {
	AgentID string
	All     bool
}

// SessionDeleteReq erases one session: the conversation and everything keyed to
// it. Distinct from SessionStopReq, which ends a session and keeps its history.
type SessionDeleteReq struct{ AgentID string }

// SessionRenameReq gives a conversation a display name.
type SessionRenameReq struct{ AgentID, Name string }

// ProcessShowReq asks for one process in detail.
type ProcessShowReq struct {
	ID    string
	Limit int
}

// ProcessControlReq starts or stops a process as the operator.
type ProcessControlReq struct {
	ID     string
	Action string // "start" | "stop"
}

// ProcessSendReq gives a live process a message from the operator.
type ProcessSendReq struct {
	ID   string
	Text string
}

// Board operator CRUD (adr/orchestrator-board.md §2.6). Create and update carry
// their payload as JSON in Text.
type RolesListReq struct{}

type BoardListReq struct{ Status string }
type BoardGetReq struct{ ID string }
type BoardCreateReq struct{ Title, Spec, Role string; Priority int; PostedBy string }
type BoardUpdateReq struct {
	ID    string
	Patch map[string]json.RawMessage
}
type BoardDeleteReq struct{ ID string }

// PluginInstallReq carries a plugin's files (relpath → base64) in the
// operator-only plugin_install verb (adr/agents-concept.md A7).
type PluginInstallReq struct{ Files map[string]string }

// Agent verbs (adr/agents-concept.md A5): stored agent definitions, composed and
// run through the daemon. Create and update carry their payload as JSON in Text;
// get, update, delete and run carry the agent id in ID.
type AgentListReq struct{}
type AgentGetReq struct{ ID string }
type AgentCreateReq struct{ Definition json.RawMessage }
type AgentUpdateReq struct {
	ID    string
	Patch json.RawMessage
}
type AgentDeleteReq struct{ ID string }
type AgentRunReq struct {
	ID          string
	Interactive bool
}
type AgentExportReq struct{ ID string }
type AgentImportReq struct{ Bundle json.RawMessage }
type AgentApproveReq struct{ ID string }

// Agent-worker channel (adr/agent-processes.md): an agent-worker child process
// registers its connection, streams progress/journal events, and delivers its
// final result. The daemon forces agent_id from the connection binding, so the
// worker's own agent_id field on worker_event/worker_result is advisory only.
type AgentWorkerRegisterReq struct {
	AgentID  string
	Role     string
	ParentID string
	Pid      int
}
type WorkerEventReq struct{ Event json.RawMessage }
type WorkerResultReq struct {
	AgentID string
	TaskID  string
	Result  string
	Status  string
}
type WorkerTokenReq struct {
	AgentID string
	Role    string
	TTL     int
}
type WorkerTokenValidateReq struct{ Token string }
type WorkerAskReq struct {
	Question string
	Options  []string
	ParentID string
}
type IndexTurnReq struct {
	AgentID string
	Payload json.RawMessage
	Token   string
}

// SupervisorEventReq is one journaled supervisor event forwarded by a
// `nine supervisor-worker` child (adr/agent-processes.md P4).
type SupervisorEventReq struct {
	Seq     int64
	AgentID string
	Kind    string
	Payload string
}

// ToolDeleteReq deletes a tool Nine wrote; any other tool is refused.
type ToolDeleteReq struct {
	Tool string
}

// ToolVersionsReq asks for a tool's versions.
type ToolVersionsReq struct {
	Tool string
}

// ToolRestoreReq restores a version of a tool.
type ToolRestoreReq struct {
	Tool    string
	Version string
}

// ToolCallReq invokes one tool once, for testing. LiveState opts out of the
// scratch state namespace a test call gets by default.
type ToolCallReq struct {
	Tool      string
	Args      json.RawMessage
	LiveState bool
	Token     string // scoped worker token, for llm_complete from non-worker callers
}

// WorkflowStopReq cancels an active workflow.
type WorkflowStopReq struct{ ID string }

// WorkflowFailReq marks one workflow, or all of them, failed.
type WorkflowFailReq struct {
	ID  string
	All bool
}

// ListNotificationsReq reads the notification feed. All includes seen entries.
type ListNotificationsReq struct{ All bool }

// PluginCallReq invokes a tool directly, bypassing the agent loop.
type PluginCallReq struct {
	Tool string
	Args json.RawMessage
}

// HumanAnswerReq delivers a human's answer to a pending ask_human.
type HumanAnswerReq struct {
	AgentID   string
	RequestID string
	Answer    string
}

// GrantsDecideReq settles one capability request, or revokes one grant in force.
// Action is "approve", "deny" or "revoke"; ID names a request for the first two
// and a grant for the third.
type GrantsDecideReq struct {
	ID     string
	Action string
}

// GoalCreateReq creates a goal on the operator's behalf. ParentID names a parent
// goal; empty makes a top-level goal, which gets a pursue session.
type GoalCreateReq struct {
	Description string
	ParentID    string
	// Schedule makes a top-level goal recurring (cron.ParseCadence).
	Schedule string
}

// GoalDeleteReq deletes a goal, its sub-goals, and stops its pursue session.
type GoalDeleteReq struct{ ID string }

// BackupReq asks for a snapshot, with the workspace when Workspace is set.
type BackupReq struct{ Workspace bool }

// WorkspaceReq is a workspace file operation (Action is one of
// WorkspaceActions); Args is its JSON WorkspaceArgs.
type WorkspaceReq struct {
	Action string
	Args   json.RawMessage
}

// DatabaseReq is a database operation (Action is one of DatabaseActions); Args
// is its JSON DatabaseArgs.
type DatabaseReq struct {
	Action string
	Args   json.RawMessage
}

// SkillGetReq asks for one skill with its body.
type SkillGetReq struct{ Name string }

// SkillCreateReq writes a new skill (operator REST only, adr/agents-concept.md
// A8, Q23 — the model's skill_write calls the same store layer).
type SkillCreateReq struct {
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Tags        []string `json:"tags"`
	Content     string   `json:"content"`
}

// SkillUpdateReq patches one skill; Patch carries the JSON fields to change.
type SkillUpdateReq struct {
	ID    string
	Patch map[string]json.RawMessage
}

// SkillDeleteReq deletes one skill by name.
type SkillDeleteReq struct{ ID string }

// MemoryGetReq asks for one key of the key-value memory, with its value.
type MemoryGetReq struct{ Key string }

// MemorySetReq sets one key of the key-value memory (operator REST only).
type MemorySetReq struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// MemoryDeleteReq deletes one key of the key-value memory.
type MemoryDeleteReq struct{ Key string }

// GoalSetStatusReq sets a goal's status as the operator.
type GoalSetStatusReq struct {
	ID     string
	Status string
}

// SessionHistoryReq asks for a session's transcript.
type SessionHistoryReq struct{ AgentID string }

// SessionEventsReq asks for a session's raw journal. Turn is 0 for every turn,
// N for turn N, -1 for the latest.
type SessionEventsReq struct {
	AgentID string
	Turn    int
}

// WatchReq follows a session's progress events for as long as the connection
// stays open.
type WatchReq struct{ AgentID string }

// TurnCancelReq cancels the turn a session is running, keeping the session.
type TurnCancelReq struct{ AgentID string }

// JournalFollowReq follows the whole journal for as long as the connection
// stays open. After is the last seq the client has, 0 for none; Tail is how
// many earlier events a client with none wants first.
type JournalFollowReq struct {
	After int64
	Tail  int
}

// QueryReq is every request that carries no fields of its own — status and the
// list/reload verbs. They share a struct rather than each having an empty one:
// an empty struct per type would be eleven names that differ in nothing, and a
// handler that needs to tell them apart still has Kind.
type QueryReq struct{ Kind MsgType }

func (NewConversationReq) Type() MsgType   { return TypeNewConversation }
func (AttachReq) Type() MsgType            { return TypeAttach }
func (UserTurnReq) Type() MsgType          { return TypeUserTurn }
func (SetPlanModeReq) Type() MsgType       { return TypeSetPlanMode }
func (ContextReq) Type() MsgType           { return TypeContext }
func (SessionStopReq) Type() MsgType       { return TypeSessionStop }
func (SessionDeleteReq) Type() MsgType     { return TypeSessionDelete }
func (SessionRenameReq) Type() MsgType     { return TypeSessionRename }
func (ProcessShowReq) Type() MsgType       { return TypeProcessShow }
func (ProcessControlReq) Type() MsgType    { return TypeProcessControl }
func (ProcessSendReq) Type() MsgType       { return TypeProcessSend }
func (BoardListReq) Type() MsgType         { return TypeBoardList }
func (BoardGetReq) Type() MsgType          { return TypeBoardGet }
func (BoardCreateReq) Type() MsgType       { return TypeBoardCreate }
func (BoardUpdateReq) Type() MsgType       { return TypeBoardUpdate }
func (BoardDeleteReq) Type() MsgType       { return TypeBoardDelete }
func (PluginInstallReq) Type() MsgType     { return TypePluginInstall }
func (AgentListReq) Type() MsgType         { return TypeAgentList }
func (AgentGetReq) Type() MsgType          { return TypeAgentGet }
func (AgentCreateReq) Type() MsgType       { return TypeAgentCreate }
func (AgentUpdateReq) Type() MsgType       { return TypeAgentUpdate }
func (AgentDeleteReq) Type() MsgType       { return TypeAgentDelete }
func (AgentRunReq) Type() MsgType          { return TypeAgentRun }
func (AgentExportReq) Type() MsgType       { return TypeAgentExport }
func (AgentImportReq) Type() MsgType       { return TypeAgentImport }
func (AgentApproveReq) Type() MsgType      { return TypeAgentApprove }
func (AgentWorkerRegisterReq) Type() MsgType { return TypeAgentWorkerRegister }
func (WorkerEventReq) Type() MsgType         { return TypeWorkerEvent }
func (WorkerResultReq) Type() MsgType        { return TypeWorkerResult }
func (WorkerTokenReq) Type() MsgType         { return TypeWorkerToken }
func (WorkerTokenValidateReq) Type() MsgType { return TypeWorkerTokenValidate }
func (WorkerAskReq) Type() MsgType          { return TypeWorkerAsk }
func (IndexTurnReq) Type() MsgType           { return TypeIndexTurn }
func (SupervisorEventReq) Type() MsgType     { return TypeSupervisorEvent }
func (RolesListReq) Type() MsgType         { return TypeRolesList }
func (ToolCallReq) Type() MsgType          { return TypeToolCall }
func (ToolDeleteReq) Type() MsgType        { return TypeToolDelete }
func (ToolVersionsReq) Type() MsgType      { return TypeToolVersions }
func (ToolRestoreReq) Type() MsgType       { return TypeToolRestore }
func (WorkflowStopReq) Type() MsgType      { return TypeWorkflowStop }
func (WorkflowFailReq) Type() MsgType      { return TypeWorkflowFail }
func (ListNotificationsReq) Type() MsgType { return TypeListNotifications }
func (PluginCallReq) Type() MsgType        { return TypePluginCall }
func (HumanAnswerReq) Type() MsgType       { return TypeHumanInputAnswer }
func (GrantsDecideReq) Type() MsgType      { return TypeGrantsDecide }
func (GoalCreateReq) Type() MsgType        { return TypeGoalCreate }
func (GoalDeleteReq) Type() MsgType        { return TypeGoalDelete }
func (GoalSetStatusReq) Type() MsgType     { return TypeGoalSetStatus }
func (SkillGetReq) Type() MsgType          { return TypeSkillGet }
func (SkillCreateReq) Type() MsgType       { return TypeSkillCreate }
func (SkillUpdateReq) Type() MsgType       { return TypeSkillUpdate }
func (SkillDeleteReq) Type() MsgType       { return TypeSkillDelete }
func (MemoryGetReq) Type() MsgType         { return TypeMemoryGet }
func (MemorySetReq) Type() MsgType         { return TypeMemorySet }
func (MemoryDeleteReq) Type() MsgType      { return TypeMemoryDelete }
func (BackupReq) Type() MsgType            { return TypeBackup }
func (WorkspaceReq) Type() MsgType         { return TypeWorkspace }
func (DatabaseReq) Type() MsgType          { return TypeDatabase }
func (SessionHistoryReq) Type() MsgType    { return TypeSessionHistory }
func (SessionEventsReq) Type() MsgType     { return TypeSessionEvents }
func (WatchReq) Type() MsgType             { return TypeWatch }
func (JournalFollowReq) Type() MsgType     { return TypeJournalFollow }
func (TurnCancelReq) Type() MsgType        { return TypeTurnCancel }
func (q QueryReq) Type() MsgType           { return q.Kind }

// queryKinds are the field-less requests QueryReq stands for.
var queryKinds = map[MsgType]bool{
	TypeStatus: true, TypeConfig: true, TypeSelfModel: true, TypeMemoryList: true, TypeListGoals: true, TypeListWorkflows: true,
	TypeListTools: true, TypePluginsList: true, TypePluginsReload: true,
	TypeToolsList: true, TypeToolsReload: true, TypeSessionsList: true,
	TypeProcessList: true, TypeGrantsList: true, TypeListSkills: true,
	TypeListHumanRequests: true,
}

// DecodeRequest turns a wire message into the typed request it represents.
//
// It runs ValidateClient first, so a handler never receives a request missing a
// field its type requires (R-PROTO.11) — the decoded struct is not merely typed
// but populated. An unroutable type is reported here rather than reaching a
// handler, which is what lets the caller's type switch have no default case for
// "unknown".
func DecodeRequest(m Msg) (Request, error) {
	if err := m.ValidateClient(); err != nil {
		return nil, err
	}
	if queryKinds[m.Type] {
		return QueryReq{Kind: m.Type}, nil
	}
	switch m.Type {
	case TypeNewConversation:
		return NewConversationReq{Interactive: m.Interactive, Role: m.Role}, nil
	case TypeAttach:
		return AttachReq{AgentID: m.AgentID}, nil
	case TypeUserTurn:
		return UserTurnReq{AgentID: m.AgentID, Text: m.Text, ForceThink: m.ForceThink}, nil
	case TypeSetPlanMode:
		return SetPlanModeReq{AgentID: m.AgentID, Mode: m.Text}, nil
	case TypeContext:
		return ContextReq{AgentID: m.AgentID}, nil
	case TypeSessionStop:
		// "--all" is a sentinel in Text on the wire; the struct says what it means.
		return SessionStopReq{AgentID: m.AgentID, All: m.Text == "--all"}, nil
	case TypeSessionDelete:
		return SessionDeleteReq{AgentID: m.AgentID}, nil
	case TypeSessionRename:
		return SessionRenameReq{AgentID: m.AgentID, Name: m.Name}, nil
	case TypeProcessShow:
		return ProcessShowReq{ID: m.AgentID, Limit: m.Limit}, nil
	case TypeProcessControl:
		return ProcessControlReq{ID: m.AgentID, Action: m.Text}, nil
	case TypeProcessSend:
		return ProcessSendReq{ID: m.AgentID, Text: m.Text}, nil
	case TypeBoardList:
		return BoardListReq{Status: m.Text}, nil
	case TypeBoardGet:
		return BoardGetReq{ID: m.ID}, nil
	case TypeBoardCreate:
		var cs struct {
			Title    string `json:"title"`
			Spec     string `json:"spec"`
			Role     string `json:"role"`
			Priority int    `json:"priority"`
			PostedBy string `json:"posted_by"`
		}
		_ = json.Unmarshal([]byte(m.Text), &cs)
		return BoardCreateReq{Title: cs.Title, Spec: cs.Spec, Role: cs.Role, Priority: cs.Priority, PostedBy: cs.PostedBy}, nil
	case TypeBoardUpdate:
		var patch map[string]json.RawMessage
		_ = json.Unmarshal([]byte(m.Text), &patch)
		return BoardUpdateReq{ID: m.ID, Patch: patch}, nil
	case TypeBoardDelete:
		return BoardDeleteReq{ID: m.ID}, nil
	case TypePluginInstall:
		var pl struct {
			Files map[string]string `json:"files"`
		}
		_ = json.Unmarshal([]byte(m.Text), &pl)
		return PluginInstallReq{Files: pl.Files}, nil
	case TypeAgentList:
		return AgentListReq{}, nil
	case TypeAgentGet:
		return AgentGetReq{ID: m.ID}, nil
	case TypeAgentCreate:
		return AgentCreateReq{Definition: json.RawMessage(m.Text)}, nil
	case TypeAgentUpdate:
		return AgentUpdateReq{ID: m.ID, Patch: json.RawMessage(m.Text)}, nil
	case TypeAgentDelete:
		return AgentDeleteReq{ID: m.ID}, nil
	case TypeAgentRun:
		return AgentRunReq{ID: m.ID, Interactive: m.Interactive}, nil
	case TypeAgentExport:
		return AgentExportReq{ID: m.ID}, nil
	case TypeAgentImport:
		return AgentImportReq{Bundle: json.RawMessage(m.Text)}, nil
	case TypeAgentApprove:
		return AgentApproveReq{ID: m.ID}, nil
	case TypeAgentWorkerRegister:
		return AgentWorkerRegisterReq{AgentID: m.AgentID, Role: m.Role, ParentID: m.ParentID, Pid: m.Pid}, nil
	case TypeWorkerEvent:
		return WorkerEventReq{Event: m.Event}, nil
	case TypeWorkerResult:
		return WorkerResultReq{AgentID: m.AgentID, TaskID: m.ID, Result: m.Text, Status: m.Status}, nil
	case TypeWorkerToken:
		return WorkerTokenReq{AgentID: m.AgentID, Role: m.Role, TTL: m.TimeoutSeconds}, nil
	case TypeWorkerTokenValidate:
		return WorkerTokenValidateReq{Token: m.Text}, nil
	case TypeWorkerAsk:
		return WorkerAskReq{Question: m.Question, Options: m.Options, ParentID: m.ParentID}, nil
	case TypeIndexTurn:
		return IndexTurnReq{AgentID: m.AgentID, Payload: json.RawMessage(m.Text), Token: m.Token}, nil
	case TypeSupervisorEvent:
		var body struct {
			Kind    string `json:"kind"`
			Payload string `json:"payload"`
		}
		if m.Text != "" {
			if err := json.Unmarshal([]byte(m.Text), &body); err != nil {
				return nil, fmt.Errorf("supervisor_event: bad body: %w", err)
			}
		}
		return SupervisorEventReq{Seq: m.After, AgentID: m.AgentID, Kind: body.Kind, Payload: body.Payload}, nil
	case TypeRolesList:
		return RolesListReq{}, nil
	case TypeToolDelete:
		return ToolDeleteReq{Tool: m.ToolName}, nil
	case TypeToolVersions:
		return ToolVersionsReq{Tool: m.ToolName}, nil
	case TypeToolRestore:
		return ToolRestoreReq{Tool: m.ToolName, Version: m.Text}, nil
	case TypeToolCall:
		return ToolCallReq{Tool: m.ToolName, Args: m.ToolInput, LiveState: m.Text == "--live-state", Token: m.Token}, nil
	case TypeWorkflowStop:
		return WorkflowStopReq{ID: m.Text}, nil
	case TypeWorkflowFail:
		if m.Text == "--all" {
			return WorkflowFailReq{All: true}, nil
		}
		return WorkflowFailReq{ID: m.Text}, nil
	case TypeListNotifications:
		return ListNotificationsReq{All: m.Text == "--all"}, nil
	case TypePluginCall:
		return PluginCallReq{Tool: m.ToolName, Args: m.ToolInput}, nil
	case TypeHumanInputAnswer:
		return HumanAnswerReq{AgentID: m.AgentID, RequestID: m.RequestID, Answer: m.Answer}, nil
	case TypeGrantsDecide:
		return GrantsDecideReq{ID: m.RequestID, Action: m.Text}, nil
	case TypeGoalCreate:
		return GoalCreateReq{Description: m.Text, ParentID: m.ID, Schedule: m.Schedule}, nil
	case TypeGoalDelete:
		return GoalDeleteReq{ID: m.Text}, nil
	case TypeGoalSetStatus:
		return GoalSetStatusReq{ID: m.ID, Status: m.Text}, nil
	case TypeSkillGet:
		return SkillGetReq{Name: m.Text}, nil
	case TypeSkillCreate:
		var cs SkillCreateReq
		_ = json.Unmarshal([]byte(m.Text), &cs)
		return cs, nil
	case TypeSkillUpdate:
		var patch map[string]json.RawMessage
		_ = json.Unmarshal([]byte(m.Text), &patch)
		return SkillUpdateReq{ID: m.ID, Patch: patch}, nil
	case TypeSkillDelete:
		return SkillDeleteReq{ID: m.ID}, nil
	case TypeMemoryGet:
		return MemoryGetReq{Key: m.Text}, nil
	case TypeMemorySet:
		var ms MemorySetReq
		_ = json.Unmarshal([]byte(m.Text), &ms)
		return ms, nil
	case TypeMemoryDelete:
		return MemoryDeleteReq{Key: m.Text}, nil
	case TypeBackup:
		return BackupReq{Workspace: m.Text == BackupWorkspace}, nil
	case TypeWorkspace:
		return WorkspaceReq{Action: m.Text, Args: m.ToolInput}, nil
	case TypeDatabase:
		return DatabaseReq{Action: m.Text, Args: m.ToolInput}, nil
	case TypeSessionHistory:
		return SessionHistoryReq{AgentID: m.AgentID}, nil
	case TypeSessionEvents:
		return SessionEventsReq{AgentID: m.AgentID, Turn: m.Turn}, nil
	case TypeWatch:
		return WatchReq{AgentID: m.AgentID}, nil
	case TypeJournalFollow:
		return JournalFollowReq{After: m.After, Tail: m.Limit}, nil
	case TypeTurnCancel:
		return TurnCancelReq{AgentID: m.AgentID}, nil
	}
	return nil, fmt.Errorf("unknown message type: %s", m.Type)
}
