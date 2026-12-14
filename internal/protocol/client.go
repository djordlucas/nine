package protocol

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"time"
)

// CanConnect reports whether a daemon is listening on sock.
func CanConnect(sock string) bool {
	conn, err := net.DialTimeout("unix", sock, 200*time.Millisecond)
	if err != nil {
		return false
	}
	conn.Close()
	return true
}

// EnsureDaemon starts the daemon if none is listening on sock.
// binary is the path to the nine executable (typically os.Args[0]).
// Returns the started process if we launched it, or nil if one was already running.
func EnsureDaemon(sock, binary string) (*os.Process, error) {
	if CanConnect(sock) {
		return nil, nil
	}
	cmd := exec.Command(binary, "daemon")
	// Leave Stdout/Stderr nil so the daemon's go to os.DevNull rather than
	// being inherited from whoever started it. The caller is usually a CLI
	// command printing its own output to that terminal — a daemon writing
	// there mixes its boot log into it. With file logging disabled
	// (NINE_LOG_FILE=off, the container default) slog *is* stderr, so every
	// boot line would land there. The daemon owns its log destination; the
	// terminal is the client's, and the Setsid below already says this
	// process is detached from it.
	//
	// The daemon's own logging is unaffected — see setupLogger in
	// cmd/nine/main.go for where its output actually goes.
	//
	// Setsid puts it in a new session, so closing the terminal does not send it
	// SIGHUP.
	detachSession(cmd)
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	for range 50 {
		time.Sleep(100 * time.Millisecond)
		if CanConnect(sock) {
			return cmd.Process, nil
		}
	}
	cmd.Process.Kill() //nolint:errcheck
	// Discarding the daemon's output above means the reason is not on this
	// terminal, so say where it is rather than leaving a bare timeout.
	return nil, fmt.Errorf("daemon did not start within 5s; check its log (see NINE_LOG_FILE in docs/configuration.md) or run %q in the foreground to see why", binary+" daemon")
}

// MaxLineBytes bounds one newline-delimited message, in either direction.
//
// bufio.Scanner's default is 64 KiB, and a reply routinely exceeds that: an
// attach transcript, a journal carrying full LLM request windows, a large tool
// output. Past the limit the scanner fails with "token too long" and the
// connection is unusable, so the bound is set well above any legitimate message
// while still refusing an unbounded one.
const MaxLineBytes = 64 << 20

// NewScanner returns a line scanner sized for the wire protocol (MaxLineBytes).
func NewScanner(r io.Reader) *bufio.Scanner {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64*1024), MaxLineBytes)
	return sc
}

// Client is a connection to a running daemon.
type Client struct {
	conn    net.Conn // nil for ConnectIO
	r       io.Reader
	w       io.Writer
	scanner *bufio.Scanner
	enc     *json.Encoder
}

// Connect dials the daemon's Unix socket.
func Connect(socketPath string) (*Client, error) {
	conn, err := net.Dial("unix", socketPath)
	if err != nil {
		return nil, err
	}
	return &Client{
		conn:    conn,
		r:       conn,
		w:       conn,
		scanner: NewScanner(conn),
		enc:     json.NewEncoder(conn),
	}, nil
}

// ConnectIO speaks the daemon protocol over any reader/writer pair — a wasm
// module's stdio, bridged to the daemon socket by the wasm-runner
// (adr/wasm-agents.md), has no sockets of its own.
func ConnectIO(r io.Reader, w io.Writer) *Client {
	return &Client{
		r:       r,
		w:       w,
		scanner: NewScanner(r),
		enc:     json.NewEncoder(w),
	}
}

// Close closes the connection.
func (c *Client) Close() error {
	if c.conn != nil {
		return c.conn.Close()
	}
	return nil
}

// NewConversation asks the daemon to create a new, non-interactive
// conversation and returns its ID.
func (c *Client) NewConversation() (string, error) {
	id, _, _, err := c.NewConversationInteractive(false)
	return id, err
}

// NewConversationInteractive creates a conversation, marking it interactive
// (HITL-eligible) when interactive is true. Returns the
// new conversation's ID, its resolved role, and the daemon's instance name.
func (c *Client) NewConversationInteractive(interactive bool) (id, role, instanceName string, err error) {
	return c.NewConversationWithRole(interactive, "")
}

// NewConversationWithRole is NewConversationInteractive with the agent (role)
// the conversation runs as (adr/orchestrator-board.md §2.5); empty is the
// default, orchestrator.
func (c *Client) NewConversationWithRole(interactive bool, role string) (id, roleOut, instanceName string, err error) {
	if err := c.send(Msg{Type: TypeNewConversation, Interactive: interactive, Role: role}); err != nil {
		return "", "", "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", "", "", err
	}
	if reply.Type == TypeError {
		return "", "", "", fmt.Errorf("daemon: %s", reply.Text)
	}
	if reply.Type != TypeConversationID {
		return "", "", "", fmt.Errorf("unexpected reply: %s", reply.Type)
	}
	return reply.ID, reply.Role, reply.InstanceName, nil
}

// Attach reconnects to an existing conversation and returns an AttachResult
// with the resolved agent ID, display name, any buffered tool events from while
// no client was connected, and the last completed response if available.
func (c *Client) Attach(agentID string) (AttachResult, error) {
	if err := c.send(NewAttachMsg(agentID)); err != nil {
		return AttachResult{}, err
	}
	reply, err := c.recv()
	if err != nil {
		return AttachResult{}, err
	}
	if reply.Type == TypeError {
		return AttachResult{}, fmt.Errorf("daemon: %s", reply.Text)
	}
	if reply.Type != TypeOK {
		return AttachResult{}, fmt.Errorf("unexpected reply: %s", reply.Type)
	}
	resolved := reply.AgentID
	if resolved == "" {
		resolved = agentID
	}
	return AttachResult{
		AgentID:         resolved,
		Name:            reply.Name,
		InstanceName:    reply.InstanceName,
		Role:            reply.Role,
		ReplayEvents:    reply.ReplayEvents,
		PendingResponse: reply.PendingResponse,
		History:         reply.History,
	}, nil
}

// Turn sends a user message and returns the assistant's response.
// Progress events are silently discarded; use TurnWithProgress to receive them.
func (c *Client) Turn(agentID, text string) (string, error) {
	return c.TurnWithProgress(agentID, text, nil)
}

// TurnWithProgress sends a user message and calls onProgress (if non-nil) for
// each tool event received before the final response.
func (c *Client) TurnWithProgress(agentID, text string, onProgress func(ProgressEvent)) (string, error) {
	return c.turnWithProgress(agentID, text, false, onProgress)
}

// TurnForced is like TurnWithProgress but forces native thinking / the analysis
// pass for this turn (the /think command).
func (c *Client) TurnForced(agentID, text string, onProgress func(ProgressEvent)) (string, error) {
	return c.turnWithProgress(agentID, text, true, onProgress)
}

func (c *Client) turnWithProgress(agentID, text string, forceThink bool, onProgress func(ProgressEvent)) (string, error) {
	msg := NewUserTurnMsg(agentID, text)
	msg.ForceThink = forceThink
	if err := c.send(msg); err != nil {
		return "", err
	}

	for {
		msg, err := c.recv()
		if err != nil {
			return "", err
		}
		if evt, ok := msg.ToProgressEvent(); ok {
			if onProgress != nil {
				onProgress(evt)
			}
			continue
		}
		switch msg.Type {
		case TypeResponse:
			// Consume the trailing "done" message.
			if done, err := c.recv(); err != nil {
				return "", err
			} else if done.Type == TypeError {
				return "", fmt.Errorf("daemon: %s", done.Text)
			}
			return msg.Text, nil
		case TypeError:
			return "", fmt.Errorf("daemon: %s", msg.Text)
		default:
			return "", fmt.Errorf("unexpected reply: %s", msg.Type)
		}
	}
}

// TurnOutcome is how a SubmitTurn settled.
type TurnOutcome int

const (
	// TurnCompleted: the turn ran and replied.
	TurnCompleted TurnOutcome = iota
	// TurnFailed: the turn ran and failed; the error is the turn's.
	TurnFailed
	// TurnQueued: the session was mid-turn, so the message was queued for its
	// next one.
	TurnQueued
)

// SubmitTurn sends a user turn and waits for it to settle, discarding the
// turn's progress events — for a client that follows the session through a
// watch and needs only to know what became of its submission. text is the
// reply for TurnCompleted, the error for TurnFailed, and the daemon's notice
// for TurnQueued. err is set only when the daemon rejected the request outright
// (no such session, a queue failure) or the connection failed.
func (c *Client) SubmitTurn(agentID, text string, forceThink bool) (TurnOutcome, string, error) {
	msg := NewUserTurnMsg(agentID, text)
	msg.ForceThink = forceThink
	if err := c.send(msg); err != nil {
		return 0, "", err
	}
	for {
		m, err := c.recv()
		if err != nil {
			return 0, "", err
		}
		switch {
		case m.Type == TypeNotice && m.Status == StatusQueued:
			return TurnQueued, m.Text, nil
		case m.Type == TypeError && m.Status == StatusTurnFailed:
			return TurnFailed, m.Text, nil
		case m.Type == TypeError:
			return 0, "", fmt.Errorf("daemon: %s", m.Text)
		case m.Type == TypeResponse:
			if done, err := c.recv(); err != nil {
				return 0, "", err
			} else if done.Type == TypeError {
				return 0, "", fmt.Errorf("daemon: %s", done.Text)
			}
			return TurnCompleted, m.Text, nil
		}
	}
}

// AnswerHuman delivers a human's answer to a pending ask_human request. It is
// sent on its own connection (the turn's connection is blocked reading the
// in-flight stream), and returns once the daemon acknowledges.
func (c *Client) AnswerHuman(agentID, requestID, answer string) error {
	if err := c.send(NewHumanInputAnswerMsg(agentID, requestID, answer)); err != nil {
		return err
	}
	reply, err := c.recv()
	if err != nil {
		return err
	}
	return expectReply(reply, TypeHumanInputAnswer)
}

// QueueTurn sends a user turn on a fresh connection while the main turn stream
// is in flight. The daemon detects the worker is busy and queues the message
// (docs/queued-messages.md). Returns the notice text from the daemon, or an
// error. Unlike TurnWithProgress, this does not wait for a full response — the
// daemon sends a notice when the message is queued.
func (c *Client) QueueTurn(agentID, text string) (string, error) {
	if err := c.send(NewUserTurnMsg(agentID, text)); err != nil {
		return "", err
	}
	for {
		msg, err := c.recv()
		if err != nil {
			return "", err
		}
		switch msg.Type {
		case TypeNotice:
			return msg.Text, nil
		case TypeError:
			return "", fmt.Errorf("daemon: %s", msg.Text)
		}
	}
}

// Status requests daemon status information.
// Config returns the configuration the daemon runs with, as TOML: only what
// is set, credentials hidden.
func (c *Client) Config() (string, error) {
	if err := c.send(NewQueryMsg(TypeConfig)); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, TypeConfig); err != nil {
		return "", err
	}
	return reply.Text, nil
}

// SelfModel returns the keys that ride in every turn's self-model block, in
// the order the block shows them; a key never written is left out.
func (c *Client) SelfModel() ([]SelfModelEntry, error) {
	if err := c.send(NewQueryMsg(TypeSelfModel)); err != nil {
		return nil, err
	}
	reply, err := c.recv()
	if err != nil {
		return nil, err
	}
	if err := expectReply(reply, TypeSelfModel); err != nil {
		return nil, err
	}
	var out []SelfModelEntry
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return nil, fmt.Errorf("decode self_model: %w", err)
	}
	return out, nil
}

func (c *Client) Status() (*StatusInfo, error) {
	if err := c.send(NewQueryMsg(TypeStatus)); err != nil {
		return nil, err
	}
	reply, err := c.recv()
	if err != nil {
		return nil, err
	}
	if err := expectReply(reply, TypeStatus); err != nil {
		return nil, err
	}
	var info StatusInfo
	if err := json.Unmarshal([]byte(reply.Text), &info); err != nil {
		return nil, fmt.Errorf("decode status: %w", err)
	}
	return &info, nil
}

// ListGoals requests the goal list from the daemon. Returns raw JSON.
func (c *Client) ListGoals() (string, error) {
	return c.queryList(TypeListGoals)
}

// ListNotifications requests the human-facing notification feed. When all is
// true the full history is returned and nothing is marked seen; otherwise only
// unseen entries are returned and they are marked seen. Returns raw JSON.
func (c *Client) ListNotifications(all bool) (string, error) {
	m := NewQueryMsg(TypeListNotifications)
	if all {
		m.Text = "--all"
	}
	if err := c.send(m); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, TypeListNotifications); err != nil {
		return "", err
	}
	return reply.Text, nil
}

// ListWorkflows requests the workflow list from the daemon. Returns raw JSON.
func (c *Client) ListWorkflows() (string, error) {
	return c.queryList(TypeListWorkflows)
}

// StopWorkflow sends a workflow_stop message to cancel an active workflow.
func (c *Client) StopWorkflow(id string) error {
	if err := c.send(NewWorkflowStopMsg(id)); err != nil {
		return err
	}
	reply, err := c.recv()
	if err != nil {
		return err
	}
	return expectReply(reply, TypeWorkflowStop)
}

// FailWorkflow sends a workflow_fail message to mark workflow(s) as failed.
func (c *Client) FailWorkflow(id string, all bool) error {
	text := id
	if all {
		text = "--all"
	}
	if err := c.send(NewWorkflowFailMsg(text)); err != nil {
		return err
	}
	reply, err := c.recv()
	if err != nil {
		return err
	}
	return expectReply(reply, TypeWorkflowFail)
}

// RenameSession gives a conversation the display name name and returns the
// name as the daemon stored it.
func (c *Client) RenameSession(id, name string) (string, error) {
	if err := c.send(NewSessionRenameMsg(id, name)); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, TypeSessionRename); err != nil {
		return "", err
	}
	return reply.Name, nil
}

// StopSession terminates a session by ID (or every session when all is true),
// returning the daemon's human-readable outcome message.
func (c *Client) StopSession(id string, all bool) (string, error) {
	if err := c.send(NewSessionStopMsg(id, all)); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, TypeSessionStop); err != nil {
		return "", err
	}
	return reply.Text, nil
}

// ListSessions requests the session roster: every conversation with its age,
// status, journal size, and whether the retention reaper is allowed to take it.
func (c *Client) ListSessions() ([]SessionInfo, error) {
	if err := c.send(NewSessionsListMsg()); err != nil {
		return nil, err
	}
	reply, err := c.recv()
	if err != nil {
		return nil, err
	}
	if err := expectReply(reply, TypeSessionsList); err != nil {
		return nil, err
	}
	var out []SessionInfo
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return nil, fmt.Errorf("decode sessions: %w", err)
	}
	return out, nil
}

// DeleteSession erases a session and everything keyed to it, returning the
// daemon's human-readable summary of what was removed.
//
// Distinct from StopSession, which ends a session and keeps its history. There
// is deliberately no all=true here: erasing every session at once should not be
// reachable by a flag.
func (c *Client) DeleteSession(id string) (string, error) {
	if err := c.send(NewSessionDeleteMsg(id)); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, TypeSessionDelete); err != nil {
		return "", err
	}
	return reply.Text, nil
}

// ListProcesses requests the process roster.
func (c *Client) ListProcesses() ([]ProcessInfo, error) {
	if err := c.send(NewProcessListMsg()); err != nil {
		return nil, err
	}
	reply, err := c.recv()
	if err != nil {
		return nil, err
	}
	if err := expectReply(reply, TypeProcessList); err != nil {
		return nil, err
	}
	var out []ProcessInfo
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return nil, fmt.Errorf("decode processes: %w", err)
	}
	return out, nil
}

// ShowProcess requests one process in detail, with up to n recent activity
// lines.
func (c *Client) ShowProcess(id string, n int) (ProcessInfo, error) {
	if err := c.send(NewProcessShowMsg(id, n)); err != nil {
		return ProcessInfo{}, err
	}
	reply, err := c.recv()
	if err != nil {
		return ProcessInfo{}, err
	}
	if err := expectReply(reply, TypeProcessShow); err != nil {
		return ProcessInfo{}, err
	}
	var out ProcessInfo
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return ProcessInfo{}, fmt.Errorf("decode process: %w", err)
	}
	return out, nil
}

// DeleteTool deletes a tool Nine wrote and returns the daemon's outcome. A
// shipped, operator-installed or unknown tool is refused with the reason.
func (c *Client) DeleteTool(name string) (string, error) {
	if err := c.send(NewToolDeleteMsg(name)); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, TypeToolDelete); err != nil {
		return "", err
	}
	return reply.Text, nil
}

// ToolVersions returns a tool Nine wrote with its kept versions.
func (c *Client) ToolVersions(name string) (ToolVersionsInfo, error) {
	text, err := c.textRequest(NewToolVersionsMsg(name), TypeToolVersions)
	if err != nil {
		return ToolVersionsInfo{}, err
	}
	var out ToolVersionsInfo
	if err := json.Unmarshal([]byte(text), &out); err != nil {
		return ToolVersionsInfo{}, fmt.Errorf("decode versions: %w", err)
	}
	return out, nil
}

// RestoreTool makes version of a tool Nine wrote current again, and returns
// the daemon's outcome.
func (c *Client) RestoreTool(name string, version int) (string, error) {
	return c.textRequest(NewToolRestoreMsg(name, version), TypeToolRestore)
}

// ControlProcess starts or stops a process as the operator; action is "start"
// or "stop". Returns the daemon's human-readable outcome.
func (c *Client) ControlProcess(id, action string) (string, error) {
	return c.textRequest(NewProcessControlMsg(id, action), TypeProcessControl)
}

// SendProcess gives a live process a message from the operator as its next
// trigger. Returns the daemon's human-readable outcome.
func (c *Client) SendProcess(id, text string) (string, error) {
	return c.textRequest(NewProcessSendMsg(id, text), TypeProcessSend)
}

// textRequest sends m and returns the text of a reply of type want.
func (c *Client) textRequest(m Msg, want MsgType) (string, error) {
	if err := c.send(m); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, want); err != nil {
		return "", err
	}
	return reply.Text, nil
}

// CallTool invokes one tool once, for testing, and returns the raw envelope
// JSON — including a `continue` a resumable tool produced, since that is
// exactly what is being debugged.
func (c *Client) CallTool(tool string, args json.RawMessage, liveState bool) (string, error) {
	if err := c.send(NewToolCallMsg(tool, args, liveState)); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, TypeToolCall); err != nil {
		return "", err
	}
	return reply.Text, nil
}

// CallToolWithToken is CallTool carrying a scoped worker bearer token — used
// for llm_complete by token-authenticated callers that are not on a registered
// worker connection (adr/agent-processes.md P2).
func (c *Client) CallToolWithToken(tool string, args json.RawMessage, token string) (string, error) {
	if err := c.send(NewToolCallTokenMsg(tool, args, token)); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, TypeToolCall); err != nil {
		return "", err
	}
	return reply.Text, nil
}

// ListSkills requests the skill catalog: every skill's name, description, tags
// and source, without its body.
func (c *Client) ListSkills() ([]SkillInfo, error) {
	raw, err := c.queryList(TypeListSkills)
	if err != nil {
		return nil, err
	}
	var out struct {
		Skills []SkillInfo `json:"skills"`
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil, fmt.Errorf("decode skills: %w", err)
	}
	return out.Skills, nil
}

// Backup asks the daemon to write a snapshot to a temporary file. The caller
// reads it from Path and removes it with backup.RemoveTemp when done.
func (c *Client) Backup(withWorkspace bool) (BackupResult, error) {
	var out BackupResult
	err := c.roundTrip(NewBackupMsg(withWorkspace), &out)
	return out, err
}

// Workspace runs a workspace file operation and decodes its reply into out.
func (c *Client) Workspace(action string, args WorkspaceArgs, out any) error {
	return c.roundTrip(NewWorkspaceMsg(action, args), out)
}

// Database runs a database operation and decodes its reply into out.
func (c *Client) Database(action string, args DatabaseArgs, out any) error {
	return c.roundTrip(NewDatabaseMsg(action, args), out)
}

// MemoryList lists the key-value memory's keys, with their sizes.
func (c *Client) MemoryList() ([]MemoryEntry, error) {
	var out []MemoryEntry
	err := c.roundTrip(NewQueryMsg(TypeMemoryList), &out)
	return out, err
}

// MemoryGet reads one key of the key-value memory.
func (c *Client) MemoryGet(key string) (MemoryValue, error) {
	var out MemoryValue
	err := c.roundTrip(NewMemoryGetMsg(key), &out)
	return out, err
}

// GetSkill requests one skill with its body.
func (c *Client) GetSkill(name string) (SkillDetail, error) {
	var out SkillDetail
	err := c.roundTrip(NewSkillGetMsg(name), &out)
	return out, err
}

// SkillCreate writes a new skill (operator REST only, adr/agents-concept.md
// A8, Q23 — the model's skill_write calls the same store layer).
func (c *Client) SkillCreate(name, description string, tags []string, content string) (SkillDetail, error) {
	var out SkillDetail
	err := c.roundTrip(NewSkillCreateMsg(name, description, tags, content), &out)
	return out, err
}

// SkillUpdate patches one skill; only the patch's fields change.
func (c *Client) SkillUpdate(name string, patch map[string]any) (SkillDetail, error) {
	var out SkillDetail
	err := c.roundTrip(NewSkillUpdateMsg(name, patch), &out)
	return out, err
}

// SkillDelete removes one skill by name.
func (c *Client) SkillDelete(name string) error {
	return c.roundTripText(NewSkillDeleteMsg(name))
}

// MemorySet sets one key of the key-value memory (operator REST only).
func (c *Client) MemorySet(key, value string) error {
	return c.roundTripText(NewMemorySetMsg(key, value))
}

// MemoryDelete removes one key of the key-value memory.
func (c *Client) MemoryDelete(key string) error {
	return c.roundTripText(NewMemoryDeleteMsg(key))
}

// roundTripText is roundTrip for a reply whose Text is a plain string, not JSON.
func (c *Client) roundTripText(m Msg) error {
	if err := c.send(m); err != nil {
		return err
	}
	reply, err := c.recv()
	if err != nil {
		return err
	}
	return expectReply(reply, m.Type)
}

// CreateGoal creates a goal on the operator's behalf. parentID names a parent
// goal for a sub-goal; empty creates a top-level goal with its own pursue
// session. schedule makes a top-level goal recurring: a duration ("24h") or a
// cron expression; empty is a goal worked on until it is done.
func (c *Client) CreateGoal(description, parentID, schedule string) (GoalCreateResult, error) {
	var out GoalCreateResult
	err := c.roundTrip(NewGoalCreateMsg(description, parentID, schedule), &out)
	return out, err
}

// DeleteGoal deletes a goal and its sub-goals, and stops the goal's pursue
// session.
func (c *Client) DeleteGoal(id string) (GoalDeleteResult, error) {
	var out GoalDeleteResult
	err := c.roundTrip(NewGoalDeleteMsg(id), &out)
	return out, err
}

// SetGoalStatus sets a goal's status as the operator and returns the updated
// goal as the store holds it.
func (c *Client) SetGoalStatus(id, status string) (json.RawMessage, error) {
	var out json.RawMessage
	err := c.roundTrip(NewGoalSetStatusMsg(id, status), &out)
	return out, err
}

// SessionHistory requests a session's transcript from the journal: user
// prompts (history_user), tool and sub-agent activity, and responses, in order.
func (c *Client) SessionHistory(agentID string) ([]Msg, error) {
	var out []Msg
	err := c.roundTrip(NewSessionHistoryMsg(agentID), &out)
	return out, err
}

// SessionEvents requests a session's raw event journal. turn is 0 for every
// turn, N for turn N, or -1 for the latest turn.
func (c *Client) SessionEvents(agentID string, turn int) ([]JournalEvent, error) {
	var out []JournalEvent
	err := c.roundTrip(NewSessionEventsMsg(agentID, turn), &out)
	return out, err
}

// Watch turns this connection into a feed of agentID's progress events. It
// returns once the daemon accepts — an unknown session is an error here, not
// a silent stream — and NextEvent then reads the feed. The connection carries
// nothing else afterwards; Close ends the watch.
func (c *Client) Watch(agentID string) error {
	if err := c.send(NewWatchMsg(agentID)); err != nil {
		return err
	}
	reply, err := c.recv()
	if err != nil {
		return err
	}
	return expectReply(reply, TypeWatch)
}

// FollowJournal turns this connection into a feed of the journal after seq
// after (0: from now, with up to tail earlier events first). It returns where
// the feed starts, and reset when after could not be honoured; NextJournal then
// reads the feed.
func (c *Client) FollowJournal(after int64, tail int) (start int64, reset bool, err error) {
	if err := c.send(NewJournalFollowMsg(after, tail)); err != nil {
		return 0, false, err
	}
	reply, err := c.recv()
	if err != nil {
		return 0, false, err
	}
	if err := expectReply(reply, TypeJournalFollow); err != nil {
		return 0, false, err
	}
	return reply.After, reply.Status == StatusJournalReset, nil
}

// NextJournal blocks for the next batch of events on a followed journal, in seq
// order. It returns an error once the connection closes.
func (c *Client) NextJournal() ([]JournalEvent, error) {
	reply, err := c.recv()
	if err != nil {
		return nil, err
	}
	if err := expectReply(reply, TypeJournalFollow); err != nil {
		return nil, err
	}
	var evs []JournalEvent
	if err := json.Unmarshal([]byte(reply.Text), &evs); err != nil {
		return nil, fmt.Errorf("decode journal batch: %w", err)
	}
	return evs, nil
}

// CancelTurn cancels the turn agentID is running and reports whether one was:
// false means the session exists and was idle. An unknown session is an error.
func (c *Client) CancelTurn(agentID string) (bool, error) {
	if err := c.send(NewTurnCancelMsg(agentID)); err != nil {
		return false, err
	}
	reply, err := c.recv()
	if err != nil {
		return false, err
	}
	if err := expectReply(reply, TypeTurnCancel); err != nil {
		return false, err
	}
	return reply.Text == "cancelled", nil
}

// ListHumanRequests returns the ask_human questions waiting for an answer.
func (c *Client) ListHumanRequests() ([]PendingQuestion, error) {
	var out []PendingQuestion
	err := c.roundTrip(NewQueryMsg(TypeListHumanRequests), &out)
	return out, err
}

// NextEvent blocks for the next message on a watched connection: a progress
// event, a "response" or "error" ending a turn, then "done". It returns an
// error once the connection closes.
func (c *Client) NextEvent() (Msg, error) { return c.recv() }

// roundTrip sends m, expects its type echoed back, and decodes the JSON payload
// in Text into out.
func (c *Client) roundTrip(m Msg, out any) error {
	if err := c.send(m); err != nil {
		return err
	}
	reply, err := c.recv()
	if err != nil {
		return err
	}
	if err := expectReply(reply, m.Type); err != nil {
		return err
	}
	if err := json.Unmarshal([]byte(reply.Text), out); err != nil {
		return fmt.Errorf("decode %s: %w", m.Type, err)
	}
	return nil
}

func (c *Client) queryList(msgType MsgType) (string, error) {
	if err := c.send(NewQueryMsg(msgType)); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, msgType); err != nil {
		return "", err
	}
	return reply.Text, nil
}

// Context requests a breakdown of the session's assembled context as raw JSON
// (a ninectx.Report). It performs no LLM call. The caller unmarshals the result.
func (c *Client) Context(agentID string) (string, error) {
	if err := c.send(NewContextMsg(agentID)); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, TypeContext); err != nil {
		return "", err
	}
	return reply.Text, nil
}

// ListTools requests all tool definitions from all loaded plugins.
func (c *Client) ListTools() ([]ToolSummary, error) {
	if err := c.send(NewQueryMsg(TypeListTools)); err != nil {
		return nil, err
	}
	reply, err := c.recv()
	if err != nil {
		return nil, err
	}
	if err := expectReply(reply, TypeListTools); err != nil {
		return nil, err
	}
	var tools []ToolSummary
	if err := json.Unmarshal([]byte(reply.Text), &tools); err != nil {
		return nil, fmt.Errorf("decode tools: %w", err)
	}
	return tools, nil
}

// ListPlugins requests the daemon's plugin roster: built-in and user plugins,
// each with its tools, plus any user plugins that were skipped with a reason.
func (c *Client) ListPlugins() ([]PluginStatus, error) {
	return c.pluginStatusQuery(TypePluginsList)
}

// InstallPlugin installs a user plugin into the running daemon
// (adr/agents-concept.md A7): files are keyed by path relative to
// [plugins].user_dir — one <name>.toml manifest plus its entrypoint and any
// sidecars — and are vetted (disabled list, MCP handshake, tool collision)
// before landing, then the reload starts them. Operator-only.
func (c *Client) InstallPlugin(files map[string][]byte) ([]PluginStatus, error) {
	b64 := make(map[string]string, len(files))
	for name, raw := range files {
		b64[name] = base64.StdEncoding.EncodeToString(raw)
	}
	if err := c.send(NewPluginInstallMsg(b64)); err != nil {
		return nil, err
	}
	reply, err := c.recv()
	if err != nil {
		return nil, err
	}
	if err := expectReply(reply, TypePluginInstall); err != nil {
		return nil, err
	}
	var plugins []PluginStatus
	if err := json.Unmarshal([]byte(reply.Text), &plugins); err != nil {
		return nil, fmt.Errorf("decode plugins: %w", err)
	}
	return plugins, nil
}

// ReloadPlugins asks the daemon to re-scan the user-plugin directory and reload
// it, returning the resulting roster.
func (c *Client) ReloadPlugins() ([]PluginStatus, error) {
	return c.pluginStatusQuery(TypePluginsReload)
}

// ListSandboxedTools requests the sandboxed-tool roster: every tool loaded from
// [tools].user_dir with its resolved capabilities, plus any that were skipped
// with the reason.
func (c *Client) ListSandboxedTools() ([]SandboxedToolStatus, error) {
	return c.sandboxedToolQuery(TypeToolsList)
}

// ReloadSandboxedTools asks the daemon to re-scan the sandboxed-tool directory
// and reload it, returning the resulting roster.
func (c *Client) ReloadSandboxedTools() ([]SandboxedToolStatus, error) {
	return c.sandboxedToolQuery(TypeToolsReload)
}

func (c *Client) sandboxedToolQuery(msgType MsgType) ([]SandboxedToolStatus, error) {
	if err := c.send(NewQueryMsg(msgType)); err != nil {
		return nil, err
	}
	reply, err := c.recv()
	if err != nil {
		return nil, err
	}
	if err := expectReply(reply, msgType); err != nil {
		return nil, err
	}
	var tools []SandboxedToolStatus
	if err := json.Unmarshal([]byte(reply.Text), &tools); err != nil {
		return nil, fmt.Errorf("decode sandboxed tools: %w", err)
	}
	return tools, nil
}

func (c *Client) pluginStatusQuery(msgType MsgType) ([]PluginStatus, error) {
	if err := c.send(NewQueryMsg(msgType)); err != nil {
		return nil, err
	}
	reply, err := c.recv()
	if err != nil {
		return nil, err
	}
	if err := expectReply(reply, msgType); err != nil {
		return nil, err
	}
	var plugins []PluginStatus
	if err := json.Unmarshal([]byte(reply.Text), &plugins); err != nil {
		return nil, fmt.Errorf("decode plugins: %w", err)
	}
	return plugins, nil
}

// PluginCall calls a plugin tool directly, bypassing the LLM agent.
func (c *Client) PluginCall(tool string, args json.RawMessage) (string, error) {
	if err := c.send(NewPluginCallMsg(tool, args)); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, TypePluginCall); err != nil {
		return "", err
	}
	return reply.Text, nil
}

// expectReply validates a reply before a caller reads its payload: a daemon
// error becomes a Go error, and anything other than want is refused.
//
// Every daemon handler answers a request by echoing its type back with the
// payload in Text (R-PROTO.10), so the expected type is always known. Checking
// it matters because the alternative is silent: a reply of the wrong type has an
// empty Text, so a method that only screened for "error" would hand its caller a
// successful-looking zero value. That is how a version skew or a routing bug
// reaches a user as blank output rather than as a failure.
func expectReply(reply Msg, want MsgType) error {
	if reply.Type == TypeError {
		return fmt.Errorf("daemon: %s", reply.Text)
	}
	if reply.Type != want {
		return fmt.Errorf("unexpected reply: got %q, want %q", reply.Type, want)
	}
	return nil
}

func (c *Client) send(m Msg) error { return c.enc.Encode(m) }

// Recv reads one daemon→client message. An agent-worker child uses it to wait
// for its worker_task after registering (adr/agent-processes.md).
func (c *Client) Recv() (Msg, error) { return c.recv() }

// RegisterAgentWorker announces an agent-worker child on the daemon socket:
// the agent id it runs as, its resolved leaf role, the spawning session's agent
// id (owner of any approval gates the child raises), and its pid for the
// daemon's pid registry.
func (c *Client) RegisterAgentWorker(agentID, role, parentID string, pid int) error {
	if err := c.send(NewAgentWorkerRegisterMsg(agentID, role, parentID, pid)); err != nil {
		return err
	}
	reply, err := c.recv()
	if err != nil {
		return err
	}
	return expectReply(reply, TypeOK)
}

// SendWorkerEvent appends one progress/journal event from an agent-worker
// child. The daemon forces agent_id from the connection's register binding.
func (c *Client) SendWorkerEvent(ev Msg) error {
	if err := c.send(NewWorkerEventMsg(ev)); err != nil {
		return err
	}
	reply, err := c.recv()
	if err != nil {
		return err
	}
	return expectReply(reply, TypeOK)
}

// SendWorkerResult delivers an agent-worker child's final answer for a board
// task: the result text and the outcome status ("done" | "failed" |
// "timed_out").
func (c *Client) SendWorkerResult(taskID, result, status string) error {
	if err := c.send(NewWorkerResultMsg("", taskID, result, status)); err != nil {
		return err
	}
	reply, err := c.recv()
	if err != nil {
		return err
	}
	return expectReply(reply, TypeOK)
}

// MintWorkerToken mints a scoped, short-lived bearer token for agentID/role
// (adr/agent-processes.md Q5). Returns the raw token; only its hash is stored.
func (c *Client) MintWorkerToken(agentID, role string, ttlSeconds int) (string, error) {
	if err := c.send(NewWorkerTokenMsg(agentID, role, ttlSeconds)); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, TypeWorkerToken); err != nil {
		return "", err
	}
	return reply.Text, nil
}

// ValidateWorkerToken asks the daemon whether raw is a live worker token; the
// reply's text is JSON {agent_id, role} when it is.
func (c *Client) ValidateWorkerToken(raw string) (string, error) {
	if err := c.send(NewWorkerTokenValidateMsg(raw)); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if reply.Type == TypeError {
		return "", fmt.Errorf("daemon: %s", reply.Text)
	}
	return reply.Text, nil
}

// IndexTurn hands one completed turn to the daemon's related-session indexer
// (adr/agent-processes.md P4); payload is JSON {seq, result}.
func (c *Client) IndexTurn(agentID string, payload json.RawMessage) error {
	return c.IndexTurnWithToken(agentID, payload, "")
}

// IndexTurnWithToken is IndexTurn carrying a scoped worker token for
// token-authenticated (non-worker-connection) callers.
func (c *Client) IndexTurnWithToken(agentID string, payload json.RawMessage, token string) error {
	m := NewIndexTurnMsg(agentID, payload)
	m.Token = token
	if err := c.send(m); err != nil {
		return err
	}
	reply, err := c.recv()
	if err != nil {
		return err
	}
	return expectReply(reply, TypeOK)
}

// SupervisorEvent forwards one journaled supervisor event from a
// `nine supervisor-worker` child; the daemon runs the reaction (P4).
func (c *Client) SupervisorEvent(seq int64, agentID, kind, payload string) error {
	m := NewSupervisorEventMsg(seq, agentID, kind, payload)
	if err := c.send(m); err != nil {
		return err
	}
	reply, err := c.recv()
	if err != nil {
		return err
	}
	return expectReply(reply, TypeOK)
}

// AskWorker raises a human question from an agent-worker child and blocks until
// the daemon delivers the worker_answer (adr/agent-processes.md P2). parentID
// owns the pending request; empty lets the child's own agent id own it.
func (c *Client) AskWorker(question string, options []string, parentID string) (string, error) {
	if err := c.send(NewWorkerAskMsg(question, options, parentID)); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, TypeOK); err != nil {
		return "", err
	}
	for {
		m, err := c.recv()
		if err != nil {
			return "", err
		}
		switch m.Type {
		case TypeWorkerAnswer:
			return m.Answer, nil
		case TypeError:
			return "", fmt.Errorf("daemon: %s", m.Text)
		}
	}
}

func (c *Client) recv() (Msg, error) {
	if !c.scanner.Scan() {
		if err := c.scanner.Err(); err != nil {
			return Msg{}, err
		}
		return Msg{}, fmt.Errorf("connection closed")
	}
	var m Msg
	if err := json.Unmarshal(c.scanner.Bytes(), &m); err != nil {
		return Msg{}, err
	}
	return m, nil
}

// SetPlanMode changes the reasoning mode (off | plan-only | always) for a
// session live, returning the daemon's confirmation text.
func (c *Client) SetPlanMode(agentID, mode string) (string, error) {
	if err := c.send(NewSetPlanModeMsg(agentID, mode)); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, TypeSetPlanMode); err != nil {
		return "", err
	}
	return reply.Text, nil
}

// ListCapabilities requests the generated tier's capability picture: every grant
// in force with its source, and every request the agent has made.
func (c *Client) ListCapabilities() (CapabilityState, error) {
	if err := c.send(NewQueryMsg(TypeGrantsList)); err != nil {
		return CapabilityState{}, err
	}
	reply, err := c.recv()
	if err != nil {
		return CapabilityState{}, err
	}
	if err := expectReply(reply, TypeGrantsList); err != nil {
		return CapabilityState{}, err
	}
	var state CapabilityState
	if err := json.Unmarshal([]byte(reply.Text), &state); err != nil {
		return CapabilityState{}, fmt.Errorf("decode capability state: %w", err)
	}
	return state, nil
}

// DecideCapability settles a capability request ("approve"/"deny") or revokes a
// grant ("revoke"), returning the daemon's description of what happened.
//
// An approval takes effect on the running daemon: the ceiling widens and the
// generated catalog is re-projected against it, so a tool that previously could
// not load becomes callable on the next turn without a restart.
func (c *Client) DecideCapability(id, action string) (string, error) {
	if err := c.send(NewGrantsDecideMsg(id, action)); err != nil {
		return "", err
	}
	reply, err := c.recv()
	if err != nil {
		return "", err
	}
	if err := expectReply(reply, TypeGrantsDecide); err != nil {
		return "", err
	}
	return reply.Text, nil
}

// Board operator CRUD over the daemon socket (adr/orchestrator-board.md §2.6).

// BoardList returns board tasks, optionally filtered to one status.
func (c *Client) BoardList(status string) ([]BoardTask, error) {
	if err := c.send(NewBoardListMsg(status)); err != nil {
		return nil, err
	}
	reply, err := c.recv()
	if err != nil {
		return nil, err
	}
	if err := expectReply(reply, TypeBoardList); err != nil {
		return nil, err
	}
	var out []BoardTask
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return nil, fmt.Errorf("decode board: %w", err)
	}
	return out, nil
}

// BoardGet returns one board task.
func (c *Client) BoardGet(id string) (BoardTask, error) {
	if err := c.send(NewBoardGetMsg(id)); err != nil {
		return BoardTask{}, err
	}
	reply, err := c.recv()
	if err != nil {
		return BoardTask{}, err
	}
	if err := expectReply(reply, TypeBoardGet); err != nil {
		return BoardTask{}, err
	}
	var out BoardTask
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return BoardTask{}, fmt.Errorf("decode board task: %w", err)
	}
	return out, nil
}

// BoardCreate posts a task as the operator; postedBy names the conversation
// whose board the task belongs to ("" for the operator's own).
func (c *Client) BoardCreate(title, spec, role string, priority int, postedBy string) (BoardTask, error) {
	if err := c.send(NewBoardCreateMsg(title, spec, role, priority, postedBy)); err != nil {
		return BoardTask{}, err
	}
	reply, err := c.recv()
	if err != nil {
		return BoardTask{}, err
	}
	if err := expectReply(reply, TypeBoardCreate); err != nil {
		return BoardTask{}, err
	}
	var out BoardTask
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return BoardTask{}, fmt.Errorf("decode board task: %w", err)
	}
	return out, nil
}

// BoardUpdate patches one task as the operator.
func (c *Client) BoardUpdate(id string, patch map[string]any) (BoardTask, error) {
	if err := c.send(NewBoardUpdateMsg(id, patch)); err != nil {
		return BoardTask{}, err
	}
	reply, err := c.recv()
	if err != nil {
		return BoardTask{}, err
	}
	if err := expectReply(reply, TypeBoardUpdate); err != nil {
		return BoardTask{}, err
	}
	var out BoardTask
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return BoardTask{}, fmt.Errorf("decode board task: %w", err)
	}
	return out, nil
}

// BoardDelete removes one task as the operator.
func (c *Client) BoardDelete(id string) error {
	if err := c.send(NewBoardDeleteMsg(id)); err != nil {
		return err
	}
	reply, err := c.recv()
	if err != nil {
		return err
	}
	return expectReply(reply, TypeBoardDelete)
}

// Agent verbs (adr/agents-concept.md A5): the stored agent definitions, CRUD plus
// run. Replies echo the request type with the agent(s) as JSON in Text.

func (c *Client) AgentList() ([]Agent, error) {
	if err := c.send(NewAgentListMsg()); err != nil {
		return nil, err
	}
	reply, err := c.recv()
	if err != nil {
		return nil, err
	}
	if err := expectReply(reply, TypeAgentList); err != nil {
		return nil, err
	}
	var out []Agent
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return nil, fmt.Errorf("decode agents: %w", err)
	}
	return out, nil
}

func (c *Client) AgentGet(id string) (Agent, error) {
	if err := c.send(NewAgentGetMsg(id)); err != nil {
		return Agent{}, err
	}
	reply, err := c.recv()
	if err != nil {
		return Agent{}, err
	}
	if err := expectReply(reply, TypeAgentGet); err != nil {
		return Agent{}, err
	}
	var out Agent
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return Agent{}, fmt.Errorf("decode agent: %w", err)
	}
	return out, nil
}

func (c *Client) AgentCreate(def AgentDefinition) (Agent, error) {
	if err := c.send(NewAgentCreateMsg(def)); err != nil {
		return Agent{}, err
	}
	reply, err := c.recv()
	if err != nil {
		return Agent{}, err
	}
	if err := expectReply(reply, TypeAgentCreate); err != nil {
		return Agent{}, err
	}
	var out Agent
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return Agent{}, fmt.Errorf("decode agent: %w", err)
	}
	return out, nil
}

func (c *Client) AgentUpdate(id string, patch map[string]any) (Agent, error) {
	if err := c.send(NewAgentUpdateMsg(id, patch)); err != nil {
		return Agent{}, err
	}
	reply, err := c.recv()
	if err != nil {
		return Agent{}, err
	}
	if err := expectReply(reply, TypeAgentUpdate); err != nil {
		return Agent{}, err
	}
	var out Agent
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return Agent{}, fmt.Errorf("decode agent: %w", err)
	}
	return out, nil
}

func (c *Client) AgentDelete(id string) error {
	if err := c.send(NewAgentDeleteMsg(id)); err != nil {
		return err
	}
	reply, err := c.recv()
	if err != nil {
		return err
	}
	return expectReply(reply, TypeAgentDelete)
}

// AgentRun starts a conversation from the stored agent and returns the run
// result naming both ids and the resolved role.
func (c *Client) AgentRun(id string, interactive bool) (AgentRunResult, error) {
	if err := c.send(NewAgentRunMsg(id, interactive)); err != nil {
		return AgentRunResult{}, err
	}
	reply, err := c.recv()
	if err != nil {
		return AgentRunResult{}, err
	}
	if err := expectReply(reply, TypeAgentRun); err != nil {
		return AgentRunResult{}, err
	}
	var out AgentRunResult
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return AgentRunResult{}, fmt.Errorf("decode agent run: %w", err)
	}
	return out, nil
}

// AgentExport returns the agent's bundle tar (manifest; the agent's database
// joins the bundle in phase 3, adr/agents-concept.md A4).
func (c *Client) AgentExport(id string) (AgentExportResult, error) {
	if err := c.send(NewAgentExportMsg(id)); err != nil {
		return AgentExportResult{}, err
	}
	reply, err := c.recv()
	if err != nil {
		return AgentExportResult{}, err
	}
	if err := expectReply(reply, TypeAgentExport); err != nil {
		return AgentExportResult{}, err
	}
	var out AgentExportResult
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return AgentExportResult{}, fmt.Errorf("decode agent export: %w", err)
	}
	return out, nil
}

// AgentImport imports a bundle tar and returns the staged agent it created
// (adr/agents-concept.md Q30 — approve it before running).
func (c *Client) AgentImport(tarBytes []byte) (Agent, error) {
	if err := c.send(NewAgentImportMsg(tarBytes)); err != nil {
		return Agent{}, err
	}
	reply, err := c.recv()
	if err != nil {
		return Agent{}, err
	}
	if err := expectReply(reply, TypeAgentImport); err != nil {
		return Agent{}, err
	}
	var out Agent
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return Agent{}, fmt.Errorf("decode agent import: %w", err)
	}
	return out, nil
}

// AgentApprove approves a staged (imported) agent, making it runnable.
func (c *Client) AgentApprove(id string) (Agent, error) {
	if err := c.send(NewAgentApproveMsg(id)); err != nil {
		return Agent{}, err
	}
	reply, err := c.recv()
	if err != nil {
		return Agent{}, err
	}
	if err := expectReply(reply, TypeAgentApprove); err != nil {
		return Agent{}, err
	}
	var out Agent
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return Agent{}, fmt.Errorf("decode agent approve: %w", err)
	}
	return out, nil
}

// RolesList returns the role registry (adr/orchestrator-board.md §2.2.1).
func (c *Client) RolesList() ([]RoleInfo, error) {
	if err := c.send(NewRolesListMsg()); err != nil {
		return nil, err
	}
	reply, err := c.recv()
	if err != nil {
		return nil, err
	}
	if err := expectReply(reply, TypeRolesList); err != nil {
		return nil, err
	}
	var out []RoleInfo
	if err := json.Unmarshal([]byte(reply.Text), &out); err != nil {
		return nil, fmt.Errorf("decode roles: %w", err)
	}
	return out, nil
}
