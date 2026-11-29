package runtime

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"nine/internal/agent"
	"nine/internal/memory"
	"nine/internal/plugin"
	"nine/internal/protocol"
	"nine/internal/selfmodel"
)

// handleStatus responds with daemon uptime, active agents, and loaded plugins.
func (d *Daemon) handleStatus(enc *json.Encoder) {
	d.mu.RLock()
	agents := make([]protocol.AgentInfo, 0, len(d.sessions))
	for id, w := range d.sessions {
		agents = append(agents, protocol.AgentInfo{ID: id, Name: d.names[id], Role: w.role(), PlanMode: w.planMode()})
	}
	d.mu.RUnlock()

	plugins := []string{}
	if d.mgr != nil {
		plugins = d.mgr.ListRunning()
	}

	var subAgents []protocol.SubAgentInfo
	if d.listSubAgents != nil {
		subAgents = d.listSubAgents()
	}

	var queue *protocol.QueueStat
	if d.queueDepth != nil {
		pending, inflight, maxConcurrent := d.queueDepth()
		queue = &protocol.QueueStat{Pending: pending, Inflight: inflight, MaxConcurrent: maxConcurrent}
	}

	info := protocol.StatusInfo{
		Agents:    agents,
		SubAgents: subAgents,
		Plugins:   plugins,
		Uptime:    time.Since(d.startedAt).Truncate(time.Second).String(),
		LLMQueue:  queue,
		// The cap the runner applies: [processes] max_running or its default.
		MaxRunning: d.effectiveMaxRunning(),
		Provider:   d.llmProvider,
		Model:      d.llmModel,

		InstanceName: d.InstanceName(),
	}
	data, _ := json.Marshal(info)
	enc.Encode(protocol.NewTextMsg(protocol.TypeStatus, string(data))) //nolint:errcheck
}

// handleContext returns a JSON-encoded breakdown of a session's currently
// assembled context (docs/wire-protocol). It performs no LLM call — the worker
// snapshots the same deterministic assembly it runs before each turn. An idle
// but known conversation is revived from its checkpoint first, mirroring
// userTurn.
func (d *Daemon) handleContext(ctx context.Context, enc *json.Encoder, agentID string) {
	resolved := d.resolveID(agentID)
	d.mu.RLock()
	r, ok := d.sessions[resolved]
	d.mu.RUnlock()
	if !ok {
		if err := d.attach(resolved); err != nil {
			enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("conversation %s not found", agentID))) //nolint:errcheck
			return
		}
		d.mu.RLock()
		r = d.sessions[resolved]
		d.mu.RUnlock()
	}
	if r == nil {
		enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("conversation %s not found", agentID))) //nolint:errcheck
		return
	}
	rep, err := r.InspectContext(ctx)
	if err != nil {
		enc.Encode(protocol.NewErrorMsg("inspect context: " + err.Error())) //nolint:errcheck
		return
	}
	data, _ := json.Marshal(rep)
	enc.Encode(protocol.NewTextMsg(protocol.TypeContext, string(data))) //nolint:errcheck
}

// handleListGoals returns a JSON-encoded goal list.
func (d *Daemon) handleListGoals(enc *json.Encoder) {
	if d.store == nil {
		enc.Encode(protocol.NewTextMsg(protocol.TypeListGoals, `[]`)) //nolint:errcheck
		return
	}
	goals, err := d.store.GoalList()
	if err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}
	data, _ := json.Marshal(map[string]any{"goals": goals})
	enc.Encode(protocol.NewTextMsg(protocol.TypeListGoals, string(data))) //nolint:errcheck
}

// handleListNotifications returns the human-facing notification feed as JSON.
// By default it returns unseen entries and marks them seen (an inbox that
// drains as it is read); flag "--all" returns the full history and marks
// nothing.
func (d *Daemon) handleListNotifications(enc *json.Encoder, all bool) {
	if d.store == nil {
		enc.Encode(protocol.NewTextMsg(protocol.TypeListNotifications, `{"notifications":[]}`)) //nolint:errcheck
		return
	}
	ns, err := d.store.UserNotificationList(!all)
	if err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}
	if !all {
		for _, n := range ns {
			if merr := d.store.UserNotificationMarkSeen(n.ID); merr != nil {
				slog.Warn("mark notification seen", "id", n.ID, "err", merr)
			}
		}
	}
	data, _ := json.Marshal(map[string]any{"notifications": ns})
	enc.Encode(protocol.NewTextMsg(protocol.TypeListNotifications, string(data))) //nolint:errcheck
}

// handleListWorkflows returns a JSON-encoded workflow list.
func (d *Daemon) handleListWorkflows(enc *json.Encoder) {
	if d.store == nil {
		enc.Encode(protocol.NewTextMsg(protocol.TypeListWorkflows, `[]`)) //nolint:errcheck
		return
	}
	workflows, err := d.store.WorkflowList("")
	if err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}
	data, _ := json.Marshal(map[string]any{"workflows": workflows})
	enc.Encode(protocol.NewTextMsg(protocol.TypeListWorkflows, string(data))) //nolint:errcheck
}

// newConversation creates a AgentWorker with a fresh agent loop and registers
// it. interactive marks the session HITL-eligible and persists that flag so it
// survives a daemon restart (R-HITL.1).
// newConversation creates a conversation. role names the agent it runs as
// (adr/orchestrator-board.md §2.5); empty is the default, orchestrator, and an
// unknown role is refused rather than silently defaulted.
// conversationCreator persists a conversation row. queryBackend leaves it out,
// so a test backend need not implement it (same pattern as kvReader below).
type conversationCreator interface {
	ConversationCreate(id string) error
}

func (d *Daemon) newConversation(interactive bool, role string) (string, error) {
	return d.newConversationFromAgent(interactive, role, "")
}

// newConversationFromAgent is newConversation with the stored agent the
// conversation is run from (adr/agents-concept.md A5/Q12): agentID is '' for a
// directly created conversation. The agent's role names the conversation's
// role, and the agent link is persisted so a restart rebuilds the session from
// the same bundle.
func (d *Daemon) newConversationFromAgent(interactive bool, role, agentID string) (string, error) {
	if role != "" && role != OrchestratorRole && !d.knownRole(role) {
		return "", fmt.Errorf("unknown role %q (roles_list shows the registry)", role)
	}
	id := newUUID()
	if interactive && d.hitl != nil {
		if err := d.hitl.MarkInteractive(id); err != nil {
			slog.Warn("mark interactive failed", "id", id, "err", err)
		}
	}
	r := d.makeAgentWorkerFromAgent(id, nil, interactive, role, agentID)
	d.mu.Lock()
	d.sessions[id] = r
	d.mu.Unlock()
	// Persist the row now: the session list reads the durable store, so without
	// this a fresh conversation is invisible until its first checkpoint — and
	// gone entirely after a daemon restart. The session index is written first:
	// with the per-agent layout (adr/agents-concept.md A4) it decides which
	// agent db the conversation row lands in.
	if d.store != nil {
		if si, ok := d.store.(interface{ SessionIndexSet(id, agentID string) error }); ok {
			mapAgent := agentID
			if mapAgent == "" {
				mapAgent = memory.DefaultAgentID
			}
			if err := si.SessionIndexSet(id, mapAgent); err != nil {
				slog.Warn("persist session index failed", "id", id, "err", err)
			}
		}
		if cc, ok := d.store.(conversationCreator); ok {
			if err := cc.ConversationCreate(id); err != nil {
				slog.Warn("persist new conversation failed", "id", id, "err", err)
			}
		}
		if agentID != "" {
			if cs, ok := d.store.(interface{ ConversationSetAgent(id, agentID string) error }); ok {
				if err := cs.ConversationSetAgent(id, agentID); err != nil {
					slog.Warn("persist conversation agent failed", "id", id, "agent", agentID, "err", err)
				}
			}
		}
	}
	// Journal the creation so live subscribers (the web roster) refresh at once.
	if d.sink != nil {
		raw, _ := json.Marshal(map[string]any{"role": role, "interactive": interactive})
		d.sink.Append(memory.SessionEvent{
			AgentID: id, Turn: 0, SpanID: "standing", Type: "session_created", Payload: raw,
		})
	}
	slog.Info("conversation created", "id", id, "interactive", interactive)
	return id, nil
}

// handleHumanAnswer routes a human's answer to the blocked ask_human call for
// its RequestID. It is a top-level message, not a turn — it never starts a new
// agent loop (R-HITL.6).
func (d *Daemon) handleHumanAnswer(enc *json.Encoder, req protocol.HumanAnswerReq) {
	if d.hitl == nil {
		enc.Encode(protocol.NewErrorMsg("human-in-the-loop not available")) //nolint:errcheck
		return
	}
	if !d.hitl.Answer(req.RequestID, req.Answer) {
		// "not found" lets a client tell a stale or mistyped id from a failure.
		enc.Encode(protocol.NewErrorMsg(fmt.Sprintf( //nolint:errcheck
			"pending question %s not found: it was answered, timed out, or never asked", req.RequestID)))
		return
	}
	enc.Encode(protocol.NewTextMsg(protocol.TypeHumanInputAnswer, "ok")) //nolint:errcheck
}

// attach restores an existing conversation from its checkpoint if not already
// running. Returns an error if the conversation is not found.
func (d *Daemon) attach(agentID string) error {
	d.mu.RLock()
	_, ok := d.sessions[agentID]
	d.mu.RUnlock()
	if ok {
		slog.Debug("conversation already active", "id", agentID)
		return nil
	}

	if d.ckpt == nil {
		return fmt.Errorf("conversation %s not found", agentID)
	}
	data, found, err := d.ckpt.Load(agentID)
	if err != nil {
		return fmt.Errorf("load checkpoint: %w", err)
	}
	if !found {
		return fmt.Errorf("conversation %s not found", agentID)
	}

	r := d.makeAgentWorker(agentID, data, d.isInteractive(agentID), "")

	name := d.loadName(agentID)

	d.mu.Lock()
	d.sessions[agentID] = r
	if name != "" {
		d.names[agentID] = name
	}
	d.mu.Unlock()
	slog.Info("conversation resumed from checkpoint", "id", agentID)
	return nil
}

// makeAgentWorker creates a AgentWorker for agentID, optionally restoring from
// checkpointData. interactive enables the loop's human-in-the-loop tools.
//
// A session a process drives takes its role from the process that owns it
// (adr/process-sessions.md), so attaching to a goal session or resuming one
// rebuilds the pursue role it runs under; any other session is a conversation,
// under the orchestrator role.
func (d *Daemon) makeAgentWorker(id string, checkpointData []byte, interactive bool, role string) *AgentWorker {
	return d.makeAgentWorkerFromAgent(id, checkpointData, interactive, role, "")
}

// makeAgentWorkerFromAgent is makeAgentWorker with the stored agent the session
// runs from, '' for none (adr/agents-concept.md A5).
func (d *Daemon) makeAgentWorkerFromAgent(id string, checkpointData []byte, interactive bool, role, agentID string) *AgentWorker {
	if p, ok := d.processRole(id); ok {
		return d.buildWorker(id, checkpointData, p)
	}
	if role == "" {
		role = OrchestratorRole
	}
	return d.buildWorker(id, checkpointData, RoleParams{Role: role, Interactive: interactive, AgentID: agentID})
}

// knownRole reports whether name is in the role registry.
func (d *Daemon) knownRole(name string) bool {
	if d.agent == nil {
		return false
	}
	for _, r := range d.agent.Roles() {
		if r.Name == name {
			return true
		}
	}
	return false
}

// handleRolesList returns the role registry as JSON (adr/orchestrator-board.md
// §2.2.1: the UI's agent picker and run_agent's enum both draw on this).
func (d *Daemon) handleRolesList(enc *json.Encoder) {
	if d.agent == nil {
		enc.Encode(protocol.NewErrorMsg("roles are not enabled here")) //nolint:errcheck
		return
	}
	out := make([]protocol.RoleInfo, 0)
	for _, r := range d.agent.Roles() {
		out = append(out, protocol.RoleInfo{
			Name: r.Name, Description: r.Description,
			AllTools: r.AllTools, Tools: r.Tools, Delegates: r.Delegates, Leaf: r.Leaf,
			SpawnsGoals: r.SpawnsGoals, Persists: r.Persists, Interactive: r.Interactive,
		})
	}
	raw, _ := json.Marshal(out)
	enc.Encode(protocol.NewTextMsg(protocol.TypeRolesList, string(raw))) //nolint:errcheck
}

// processRole returns the role parameters of the process owning session id,
// if one does.
func (d *Daemon) processRole(id string) (RoleParams, bool) {
	if d.procs == nil {
		return RoleParams{}, false
	}
	procs, err := d.procs.ProcessesOfSession(id)
	if err != nil {
		slog.Warn("look up the process owning a session", "id", id, "err", err)
		return RoleParams{}, false
	}
	for _, p := range procs {
		if p.Owner {
			return processRoleParams(p), true
		}
	}
	return RoleParams{}, false
}

// processRoleParams is what a session driven by p runs under: p's role, goal
// ownership when p is bound to a goal, and p's delegation opt-in. It is a
// process session, so it holds no process tools.
func processRoleParams(p memory.Process) RoleParams {
	return RoleParams{Role: p.Role, OwnsGoal: p.GoalID != "", Delegates: p.Delegates, Process: true}
}

// buildWorker creates a worker for id from explicit role parameters, restoring
// checkpointData when given.
func (d *Daemon) buildWorker(id string, checkpointData []byte, p RoleParams) *AgentWorker {
	session := d.agent.NewSession(id, p)
	loop := session.Loop
	if checkpointData != nil {
		loop.LoadState(checkpointData) //nolint:errcheck
	}

	var saveFn func(string, []byte) error
	if d.ckpt != nil {
		ckpt := d.ckpt
		saveFn = func(id string, data []byte) error { return ckpt.Save(id, data) }
	}

	stall := session.Stall
	// A session bound to a goal pauses that goal when it stalls, as the pursue
	// routine did: five turns that call no tool is a pursuit going nowhere.
	if p.OwnsGoal && d.procs != nil && stall.Limit > 0 {
		next, procs := stall.OnStall, d.procs
		stall.OnStall = func(agentID string) {
			if err := procs.GoalUpdateStatus(agentID, "paused"); err != nil {
				slog.Warn("pause a stalled session's goal", "goal_id", agentID, "err", err)
			}
			if next != nil {
				next(agentID)
			}
		}
	}
	r := newAgentWorker(id, loop, saveFn, session.Notifications, stall, d.sink)
	r.workspaceRoot = d.workspaceRoot
	r.onComplete = session.OnComplete
	if d.store != nil {
		store := d.store
		agentID := id
		r.SetDrainQueued(func() (string, error) {
			return store.DrainQueuedMessage(agentID)
		})
	}
	return r
}

// userTurn routes a user message to the AgentWorker for agentID, streaming any
// progress events to enc before sending the final response and done messages.
func (d *Daemon) userTurn(ctx context.Context, enc *json.Encoder, agentID, text string, forceThink bool) {
	d.mu.RLock()
	r, ok := d.sessions[agentID]
	existing := d.names[agentID]
	d.mu.RUnlock()
	if !ok {
		// A turn addressed to a known-but-idle conversation (e.g. after a daemon
		// restart) revives it from its checkpoint rather than erroring — attach
		// loads the checkpoint and registers the worker. It errors only when no
		// such conversation exists.
		if err := d.attach(agentID); err != nil {
			enc.Encode(protocol.NewAgentErrorMsg(agentID, fmt.Sprintf("conversation %s not found; use new_conversation first", agentID))) //nolint:errcheck
			return
		}
		d.mu.RLock()
		r = d.sessions[agentID]
		existing = d.names[agentID]
		d.mu.RUnlock()
	}

	if existing == "" {
		if name := nameFromPrompt(text); name != "" {
			d.mu.Lock()
			d.names[agentID] = name
			d.mu.Unlock()
			if err := d.saveName(agentID, name); err != nil {
				slog.Warn("save the conversation's name", "id", agentID, "err", err)
			}
			enc.Encode(protocol.NewSetNameMsg(agentID, name)) //nolint:errcheck
		}
	}

	// If the worker is mid-turn, queue the message rather than blocking until
	// the turn completes. The model is notified of queued messages via the
	// context builder and can consume them with queued_messages_get (docs/queued-messages.md).
	if r.IsBusy() {
		if d.store == nil {
			enc.Encode(protocol.NewAgentErrorMsg(agentID, "session is busy and queued messages are not available")) //nolint:errcheck
			return
		}
		if err := d.store.QueueMessage(agentID, text); err != nil {
			enc.Encode(protocol.NewAgentErrorMsg(agentID, fmt.Sprintf("failed to queue message: %v", err))) //nolint:errcheck
			return
		}
		slog.Info("message queued", "agent_id", agentID)
		queued := protocol.NewNoticeMsg(agentID, "Your message has been queued and will be available to the agent on its next turn.")
		queued.Status = protocol.StatusQueued
		enc.Encode(queued) //nolint:errcheck
		return
	}

	progressCh := make(chan protocol.Msg, 256)
	r.setProgress(func(msg protocol.Msg) {
		select {
		case progressCh <- msg:
		default:
		}
	})
	defer r.setProgress(nil)

	respCh, err := r.turnAsync(ctx, text, forceThink)
	if err != nil {
		enc.Encode(protocol.NewAgentErrorMsg(agentID, err.Error())) //nolint:errcheck
		return
	}

	for {
		select {
		case evt := <-progressCh:
			enc.Encode(evt) //nolint:errcheck
		case res := <-respCh:
			// Drain any progress events that arrived before the response.
			for {
				select {
				case evt := <-progressCh:
					enc.Encode(evt) //nolint:errcheck
				default:
					if res.err != nil {
						failed := protocol.NewAgentErrorMsg(agentID, res.err.Error())
						failed.Status = protocol.StatusTurnFailed
						enc.Encode(failed) //nolint:errcheck
					} else {
						enc.Encode(protocol.NewResponseMsg(agentID, res.text)) //nolint:errcheck
						enc.Encode(protocol.NewDoneMsg(agentID))               //nolint:errcheck
					}
					return
				}
			}
		}
	}
}

// handleConfig returns the configuration the daemon runs with, credentials
// hidden.
func (d *Daemon) handleConfig(enc *json.Encoder) {
	if d.configView == "" {
		enc.Encode(protocol.NewErrorMsg("this daemon was given no configuration to show")) //nolint:errcheck
		return
	}
	enc.Encode(protocol.NewTextMsg(protocol.TypeConfig, d.configView)) //nolint:errcheck
}

// kvReader is the store's key-value read, which the self_model query needs and
// queryBackend leaves out: a test backend need not hold a key-value store.
type kvReader interface {
	KVGetString(key string) string
}

// handleSelfModel returns the self-model as every turn's block carries it:
// each self/ key the block reads that holds something, in its order. It only
// reads; the self-model is the agent's own, changed by its turns.
func (d *Daemon) handleSelfModel(enc *json.Encoder) {
	kv, ok := d.store.(kvReader)
	if !ok {
		enc.Encode(protocol.NewErrorMsg("self-model not available")) //nolint:errcheck
		return
	}
	out := []protocol.SelfModelEntry{}
	for _, key := range selfmodel.Keys {
		if v := kv.KVGetString(key); v != "" {
			out = append(out, protocol.SelfModelEntry{Key: key, Value: v})
		}
	}
	data, _ := json.Marshal(out)
	enc.Encode(protocol.NewTextMsg(protocol.TypeSelfModel, string(data))) //nolint:errcheck
}

// kvStore is the store's key-value listing and read, which the memory queries
// need and queryBackend leaves out: a test backend need not hold one.
type kvStore interface {
	KVEntries() ([]memory.KVEntry, error)
	Get(key string) (string, bool, error)
}

// handleMemoryList lists the key-value memory's keys for the operator, as the
// agent's memory_list sees them, with each one's size. It only reads.
func (d *Daemon) handleMemoryList(enc *json.Encoder) {
	kv, ok := d.store.(kvStore)
	if !ok {
		enc.Encode(protocol.NewErrorMsg("memory not available")) //nolint:errcheck
		return
	}
	entries, err := kv.KVEntries()
	if err != nil {
		enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("list memory: %v", err))) //nolint:errcheck
		return
	}
	out := make([]protocol.MemoryEntry, len(entries))
	for i, e := range entries {
		out[i] = protocol.MemoryEntry{Key: e.Key, Bytes: e.Bytes, UpdatedAt: e.UpdatedAt}
	}
	data, _ := json.Marshal(out)
	enc.Encode(protocol.NewTextMsg(protocol.TypeMemoryList, string(data))) //nolint:errcheck
}

// handleMemoryGet reads one key of the key-value memory for the operator.
func (d *Daemon) handleMemoryGet(enc *json.Encoder, key string) {
	kv, ok := d.store.(kvStore)
	if !ok {
		enc.Encode(protocol.NewErrorMsg("memory not available")) //nolint:errcheck
		return
	}
	v, found, err := kv.Get(key)
	switch {
	case err != nil:
		enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("read memory: %v", err))) //nolint:errcheck
	case !found:
		enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("memory key %s not found", key))) //nolint:errcheck
	default:
		data, _ := json.Marshal(protocol.MemoryValue{Key: key, Value: v})
		enc.Encode(protocol.NewTextMsg(protocol.TypeMemoryGet, string(data))) //nolint:errcheck
	}
}

// handleSessionRename gives a conversation the operator's display name. It
// replaces the name inferred from the first message, and since a conversation
// is named only while it has none, no later turn renames it back.
func (d *Daemon) handleSessionRename(enc *json.Encoder, agentID, name string) {
	name = strings.TrimSpace(name)
	switch {
	case name == "":
		enc.Encode(protocol.NewErrorMsg("a conversation's name may not be empty")) //nolint:errcheck
		return
	case utf8.RuneCountInString(name) > protocol.MaxConversationName:
		enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("a conversation's name is at most %d characters", protocol.MaxConversationName))) //nolint:errcheck
		return
	case strings.IndexFunc(name, unicode.IsControl) >= 0:
		enc.Encode(protocol.NewErrorMsg("a conversation's name is one line, with no control characters")) //nolint:errcheck
		return
	}

	resolved := d.resolveID(agentID)
	d.mu.RLock()
	_, running := d.sessions[resolved]
	d.mu.RUnlock()
	if !running {
		found := false
		if d.ckpt != nil {
			_, found, _ = d.ckpt.Load(resolved)
		}
		if !found {
			enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("conversation %s not found", agentID))) //nolint:errcheck
			return
		}
	}
	if err := d.saveName(resolved, name); err != nil {
		enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("save the name: %v", err))) //nolint:errcheck
		return
	}
	d.mu.Lock()
	d.names[resolved] = name
	d.mu.Unlock()
	enc.Encode(protocol.Msg{Type: protocol.TypeSessionRename, AgentID: resolved, Name: name}) //nolint:errcheck
}

// saveName keeps a conversation's display name across restarts. The store
// keeps it in kv, where the session roster reads it: the conversations table
// holds only a JSON checkpoint and refuses a bare name. A store with no kv —
// the in-memory one tests use — takes it under the "name:" key instead.
func (d *Daemon) saveName(id, name string) error {
	if s, ok := d.ckpt.(*SQLCheckpointStore); ok {
		return s.NameSave(id, name)
	}
	if d.ckpt != nil {
		return d.ckpt.Save("name:"+id, []byte(name))
	}
	return nil
}

// loadName is the name saveName kept, or "".
func (d *Daemon) loadName(id string) string {
	if s, ok := d.ckpt.(*SQLCheckpointStore); ok {
		return s.NameLoad(id)
	}
	if d.ckpt != nil {
		if b, found, err := d.ckpt.Load("name:" + id); err == nil && found {
			return string(b)
		}
	}
	return ""
}

// handleSessionStop terminates one session (or every session, when all is set):
// it stops the running worker, drops it from the active maps, and deletes its
// persisted state so it is neither revived on the next turn/attach nor resumed
// after a daemon restart. It is the operator's escape hatch for a misbehaving or
// accidentally-created session (e.g. one spawned by a mistyped command).
func (d *Daemon) handleSessionStop(enc *json.Encoder, agentID string, all bool) {
	if all {
		d.mu.Lock()
		workers := make([]*AgentWorker, 0, len(d.sessions))
		ids := make([]string, 0, len(d.sessions))
		for id, w := range d.sessions {
			workers = append(workers, w)
			ids = append(ids, id)
			delete(d.names, id)
		}
		d.sessions = make(map[string]*AgentWorker)
		d.mu.Unlock()

		for _, w := range workers {
			w.stop()
		}
		for _, id := range ids {
			d.forgetSession(id)
		}
		enc.Encode(protocol.NewTextMsg(protocol.TypeSessionStop, fmt.Sprintf("stopped %d session(s)", len(ids)))) //nolint:errcheck
		return
	}

	resolved := d.resolveID(agentID)
	d.mu.Lock()
	w, running := d.sessions[resolved]
	delete(d.sessions, resolved)
	delete(d.names, resolved)
	d.mu.Unlock()

	if running {
		w.stop()
	}
	// Delete persisted state even for an idle session (checkpoint only, no live
	// worker). existed reports whether any trace of the session was found, so a
	// stray id is reported as not-found rather than silently "stopped".
	existed := d.forgetSession(resolved)
	if !running && !existed {
		enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("session %s not found", agentID))) //nolint:errcheck
		return
	}
	slog.Info("session stopped", "id", resolved)
	enc.Encode(protocol.NewTextMsg(protocol.TypeSessionStop, "stopped "+resolved)) //nolint:errcheck
}

// StopSession force-stops one session by id: its worker's in-flight turn is
// cancelled and its durable state removed, exactly as the operator's
// session_stop does (adr/orchestrator-board.md §2.4 — the agent_stop tool).
// It reports not-found as an error so a stray id is never silently "stopped".
func (d *Daemon) StopSession(id string) error {
	resolved := d.resolveID(id)
	d.mu.Lock()
	w, running := d.sessions[resolved]
	if running {
		delete(d.sessions, resolved)
		delete(d.names, resolved)
	}
	d.mu.Unlock()
	if !running {
		found := false
		if d.ckpt != nil {
			_, found, _ = d.ckpt.Load(resolved)
		}
		if !found {
			return fmt.Errorf("session %s not found", id)
		}
	}
	if running {
		w.stop()
	}
	d.forgetSession(resolved)
	if d.sink != nil {
		raw, _ := json.Marshal(map[string]any{"by": "agent_stop"})
		d.sink.Append(memory.SessionEvent{
			AgentID: resolved, Turn: 0, SpanID: "standing", Type: "session_stopped", Payload: raw,
		})
	}
	slog.Info("session stopped", "id", resolved, "by", "agent_stop")
	return nil
}

// forgetSession deletes a session's durable state: its checkpoint and, when a
// process store is configured, the processes driving it (stopped by the
// operator, so they do not recreate it). It reports whether any persisted trace of the session existed.
// Best-effort — persistence errors are logged, not returned.
func (d *Daemon) forgetSession(id string) bool {
	existed := false
	if d.ckpt != nil {
		if _, found, err := d.ckpt.Load(id); err == nil && found {
			existed = true
		}
		if err := d.ckpt.Delete(id); err != nil {
			slog.Warn("delete checkpoint failed", "id", id, "err", err)
		}
	}
	// A session processes drive would be recreated by their next turn: stop
	// them, as the operator — an operator's stop stays until an operator undoes
	// it.
	if d.procs != nil {
		procs, err := d.procs.ProcessesOfSession(id)
		if err != nil {
			slog.Warn("list the processes of a stopped session", "id", id, "err", err)
		}
		for _, p := range procs {
			existed = true
			if _, err := d.procs.ProcessStop(p.ID, "operator"); err != nil {
				slog.Warn("stop a stopped session's process", "id", id, "process", p.ID, "err", err)
			}
		}
		if len(procs) > 0 && d.procWake != nil {
			d.procWake()
		}
	}
	return existed
}

// handleListTools returns all tool definitions from core and all loaded plugins.
func (d *Daemon) handleListTools(enc *json.Encoder) {
	var tools []protocol.ToolSummary
	if d.mgr != nil {
		seen := map[string]bool{}
		for _, def := range agent.InterceptedDefs {
			tools = append(tools, protocol.ToolSummary{Plugin: "core", Name: def.Name, Description: def.Description, InputSchema: def.InputSchema})
			seen[def.Name] = true
		}
		// The Go shipped tools (file, http, web, time) are core handlers too
		// (adr/modular_nine.md 9.10); advertise them so the roster is whole.
		for _, def := range agent.ShippedDefs() {
			if seen[def.Name] {
				continue
			}
			tools = append(tools, protocol.ToolSummary{Plugin: "core", Name: def.Name, Description: def.Description, InputSchema: def.InputSchema})
			seen[def.Name] = true
		}
		for _, p := range d.mgr.Running() {
			for _, t := range p.Tools {
				tools = append(tools, protocol.ToolSummary{Plugin: p.Name, Name: t.Name, Description: t.Description, InputSchema: t.InputSchema})
			}
		}
	}
	if tools == nil {
		tools = []protocol.ToolSummary{}
	}
	data, _ := json.Marshal(tools)
	enc.Encode(protocol.NewTextMsg(protocol.TypeListTools, string(data))) //nolint:errcheck
}

// handlePluginCall routes a tool call directly to its handler: the core
// dispatcher for core-intercepted tools, otherwise the owning plugin.
//
// Core comes first because those tools are not backed by any subprocess — the
// memory/file/skill/doc handlers live in-process (spec/contracts/plugin.md
// R-PLUG.5) — yet list_tools advertises them under the `core` plugin, so a
// plugin-only lookup would report a tool the client can see as unknown. It also
// cannot collide with a plugin tool: the builder registers both onto one
// dispatcher per loop, so a duplicate name is already a name clash there.
//
// Sandboxed tools are resolved against the host itself rather than through a
// dispatcher, because the host is the live authority: `nine tools reload` swaps
// its registry, and a dispatcher built once at assembly would keep answering
// from the tool set that existed at boot. Agent loops have no such problem —
// they are rebuilt per turn, which is exactly the next-turn visibility R-TVM.11
// specifies — but this surface is built once and must not go stale.
func (d *Daemon) handlePluginCall(ctx context.Context, conn net.Conn, enc *json.Encoder, toolName string, args json.RawMessage) {
	if !d.toolAllowedOnConn(conn, toolName, "") {
		enc.Encode(protocol.NewErrorMsg("llm_complete is only available to a registered agent-worker connection")) //nolint:errcheck
		return
	}
	// A registered agent-worker's calls run through its per-child dispatcher
	// (role-scoped, gated, bound to the child's agent id); a tool outside that
	// dispatcher is refused — there is no fallthrough to the operator surface,
	// so the daemon stays the enforcement point (adr/agent-processes.md review
	// finding 2). llm_complete is the exception and stays on core.
	if agentID := d.workerAgentID(conn); agentID != "" && toolName != llmCompleteToolName {
		disp := d.workerDispatcher(agentID)
		if disp == nil || !disp.Has(toolName) {
			enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("tool %q is outside this agent-worker's role scope", toolName))) //nolint:errcheck
			return
		}
		result, err := disp.Dispatch(ctx, toolName, args)
		if err != nil {
			enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
			return
		}
		enc.Encode(protocol.NewTextMsg(protocol.TypePluginCall, result.Output)) //nolint:errcheck
		return
	}
	if d.core != nil && d.core.Has(toolName) {
		result, err := d.core.Dispatch(ctx, toolName, args)
		if err != nil {
			enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
			return
		}
		enc.Encode(protocol.NewTextMsg(protocol.TypePluginCall, result.Output)) //nolint:errcheck
		return
	}
	if d.mgr == nil {
		enc.Encode(protocol.NewErrorMsg("plugin caller not available")) //nolint:errcheck
		return
	}
	for _, p := range d.mgr.Running() {
		for _, t := range p.Tools {
			if t.Name == toolName {
				result, err := d.mgr.Call(ctx, p, toolName, args)
				if err != nil {
					enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
					return
				}
				enc.Encode(protocol.NewTextMsg(protocol.TypePluginCall, result.Output)) //nolint:errcheck
				return
			}
		}
	}
	enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("unknown tool: %s", toolName))) //nolint:errcheck
}

// handlePluginsList returns the plugin roster: built-in and user plugins that are
// running, plus user plugins that were skipped at load with the reason.
func (d *Daemon) handlePluginsList(enc *json.Encoder) {
	data, _ := json.Marshal(d.pluginStatuses())
	enc.Encode(protocol.NewTextMsg(protocol.TypePluginsList, string(data))) //nolint:errcheck
}

// handlePluginsReload re-scans the user-plugin directory (stopping and restarting
// only user plugins) and returns the resulting roster.
func (d *Daemon) handlePluginsReload(enc *json.Encoder) {
	if d.mgr == nil {
		enc.Encode(protocol.NewErrorMsg("plugin manager not available")) //nolint:errcheck
		return
	}
	d.mgr.ReloadUserPlugins()
	data, _ := json.Marshal(d.pluginStatuses())
	enc.Encode(protocol.NewTextMsg(protocol.TypePluginsReload, string(data))) //nolint:errcheck
}

// handlePluginInstall installs a user plugin into a running daemon
// (adr/agents-concept.md A7, Q19/Q20): files arrive base64 in the wire payload,
// land in [plugins].user_dir after the disabled/collision vetting, and the
// existing reload starts them — so their tools reach running sessions from the
// next turn (Q32). Operator-only: no model tool maps here.
func (d *Daemon) handlePluginInstall(enc *json.Encoder, filesB64 map[string]string) {
	if d.mgr == nil {
		enc.Encode(protocol.NewErrorMsg("plugin manager not available")) //nolint:errcheck
		return
	}
	files := make(map[string][]byte, len(filesB64))
	for name, b64 := range filesB64 {
		raw, err := base64.StdEncoding.DecodeString(b64)
		if err != nil {
			enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("plugin_install: %s is not base64: %v", name, err))) //nolint:errcheck
			return
		}
		files[name] = raw
	}
	if _, err := d.mgr.InstallUserPlugin(files); err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}
	data, _ := json.Marshal(d.pluginStatuses())
	enc.Encode(protocol.NewTextMsg(protocol.TypePluginInstall, string(data))) //nolint:errcheck
}

// pluginStatuses assembles the plugin roster from the manager: every running
// plugin (built-in or user) with its tools, followed by user plugins that failed
// to load, each with its skip reason.
func (d *Daemon) pluginStatuses() []protocol.PluginStatus {
	out := []protocol.PluginStatus{}
	if d.mgr == nil {
		return out
	}
	for _, p := range d.mgr.Running() {
		source := "builtin"
		if p.User {
			source = "user"
		}
		names := make([]string, len(p.Tools))
		for i, t := range p.Tools {
			names[i] = t.Name
		}
		out = append(out, protocol.PluginStatus{Name: p.Name, Source: source, Loaded: true, Tools: names})
	}
	// Skipped user plugins are not in Running(); surface them with their reason.
	for _, st := range d.mgr.UserStatus() {
		if st.Loaded {
			continue
		}
		out = append(out, protocol.PluginStatus{
			Name: st.Name, Source: "user", Loaded: false, Error: st.Err,
			Disabled: st.Err == plugin.ErrPluginDisabled.Error(),
		})
	}
	// Default plugins the operator switched off. They are not in Running() and
	// have no UserStatus, so without this they would simply be absent — and an
	// operator debugging a missing tool would have nothing to read.
	for _, name := range d.mgr.DisabledSkipped() {
		out = append(out, protocol.PluginStatus{
			Name: name, Source: "builtin", Loaded: false,
			Error: plugin.ErrPluginDisabled.Error(), Disabled: true,
		})
	}
	return out
}

// resolveID maps a friendly name or UUID prefix to a full agent ID.
// Returns query unchanged if no match is found.
func (d *Daemon) resolveID(query string) string {
	d.mu.RLock()
	defer d.mu.RUnlock()
	for id, name := range d.names {
		if name == query {
			return id
		}
	}
	for id := range d.sessions {
		if strings.HasPrefix(id, query) {
			return id
		}
	}
	return query
}

// setPlanMode changes agentID's reasoning mode live (the set_plan_mode command),
// with no daemon restart. Rejects unknown modes.
func (d *Daemon) setPlanMode(enc *json.Encoder, agentID, mode string) {
	switch mode {
	case agent.PlanModeOff, agent.PlanModePlanOnly, agent.PlanModeAlways:
	default:
		enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("invalid plan mode %q (want off | plan-only | always)", mode))) //n
		return
	}
	d.mu.RLock()
	w, ok := d.sessions[agentID]
	d.mu.RUnlock()
	if !ok {
		enc.Encode(protocol.NewAgentErrorMsg(agentID, "conversation not found")) //nolint:errcheck
		return
	}
	w.setPlanMode(mode)
	enc.Encode(protocol.NewTextMsg(protocol.TypeSetPlanMode, "plan mode: "+mode)) //nolint:errcheck
}

// handleToolsList answers with an empty roster: the sandboxed tier is gone
// (adr/modular_nine.md §9.10). The wire message stays so older clients get an
// answer rather than a dropped connection.
func (d *Daemon) handleToolsList(enc *json.Encoder) {
	data, _ := json.Marshal([]protocol.SandboxedToolStatus{})
	enc.Encode(protocol.NewTextMsg(protocol.TypeToolsList, string(data))) //nolint:errcheck
}

// handleToolsReload: nothing to re-scan; the sandboxed tier is gone.
func (d *Daemon) handleToolsReload(enc *json.Encoder) {
	enc.Encode(protocol.NewErrorMsg("the sandboxed-tool tier is removed (adr/modular_nine.md §9.10); developer tools are MCP user plugins now ([plugins].user_dir)")) //nolint:errcheck
}

// handleSessionsList returns the session roster: every conversation with its
// age, journal size, and whether the retention reaper may take it.
//
// Attached is filled from the daemon's live map rather than the store, because
// "running right now" is not something the database knows.
func (d *Daemon) handleSessionsList(enc *json.Encoder) {
	if d.store == nil {
		enc.Encode(protocol.NewErrorMsg("sessions require a configured store")) //nolint:errcheck
		return
	}
	sessions, err := d.store.SessionList()
	if err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}

	d.mu.RLock()
	live := make(map[string]bool, len(d.sessions))
	for id := range d.sessions {
		live[id] = true
	}
	names := make(map[string]string, len(d.names))
	for id, n := range d.names {
		names[id] = n
	}
	d.mu.RUnlock()

	out := make([]protocol.SessionInfo, 0, len(sessions))
	for _, s := range sessions {
		name := s.Name
		if name == "" {
			name = names[s.ID]
		}
		out = append(out, protocol.SessionInfo{
			ID:         s.ID,
			Name:       name,
			Status:     s.Status,
			AgeSeconds: s.AgeSeconds,
			Events:     s.Events,
			Protected:  s.Protected,
			Attached:   live[s.ID],
		})
	}
	payload, err := json.Marshal(out)
	if err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}
	enc.Encode(protocol.NewTextMsg(protocol.TypeSessionsList, string(payload))) //nolint:errcheck
}

// handleSessionDelete erases a session and reports what it removed.
//
// The reply names the counts rather than saying "deleted": this is the one
// operation in Nine that destroys history, and an operator who has just run it
// should be told what went, not reassured.
func (d *Daemon) handleSessionDelete(enc *json.Encoder, agentID string) {
	// Resolved before the delete, not after: resolveID prefix-matches against the
	// live session map, and by the time DeleteSession returns the entry is gone —
	// so resolving afterwards would echo back the operator's prefix instead of
	// the session it actually removed.
	resolved := d.resolveID(agentID)

	counts, err := d.DeleteSession(context.Background(), resolved)
	if err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}
	msg := fmt.Sprintf(
		"deleted %s — %d rows: %d journal events, %d notifications, %d tool-state keys, %d jobs",
		resolved, counts.Total(), counts.Events,
		counts.Notifications+counts.UserNotifications, counts.ToolState, counts.Jobs)
	enc.Encode(protocol.NewTextMsg(protocol.TypeSessionDelete, msg)) //nolint:errcheck
}

// handleProcessList returns the process roster.
func (d *Daemon) handleProcessList(enc *json.Encoder) {
	if d.standing == nil {
		enc.Encode(protocol.NewTextMsg(protocol.TypeProcessList, "[]")) //nolint:errcheck
		return
	}
	status, err := d.standing.Processes()
	if err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}
	out := make([]protocol.ProcessInfo, 0, len(status))
	for _, s := range status {
		out = append(out, processInfoOf(s))
	}
	payload, err := json.Marshal(out)
	if err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}
	enc.Encode(protocol.NewTextMsg(protocol.TypeProcessList, string(payload))) //nolint:errcheck
}

// handleProcessShow returns one process with its recent activity.
func (d *Daemon) handleProcessShow(enc *json.Encoder, id string, limit int) {
	if d.standing == nil {
		enc.Encode(protocol.NewErrorMsg("processes are not enabled here")) //nolint:errcheck
		return
	}
	if limit <= 0 {
		limit = 20
	}
	s, found, err := d.standing.ProcessOf(id, limit)
	if err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}
	if !found {
		enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("%v: %q", ErrUnknownProcess, id))) //nolint:errcheck
		return
	}
	payload, err := json.Marshal(processInfoOf(s))
	if err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}
	enc.Encode(protocol.NewTextMsg(protocol.TypeProcessShow, string(payload))) //nolint:errcheck
}

// handleToolDelete / handleToolVersions / handleToolRestore: the generated
// tier is gone (adr/modular_nine.md §9.10) — there are no model-written tools.
func (d *Daemon) handleToolDelete(enc *json.Encoder, name string) {
	enc.Encode(protocol.NewErrorMsg("the generated-tools tier is removed (adr/modular_nine.md §9.10); there are no model-written tools any more")) //nolint:errcheck
}

func (d *Daemon) handleToolVersions(enc *json.Encoder, name string) {
	enc.Encode(protocol.NewErrorMsg("the generated-tools tier is removed (adr/modular_nine.md §9.10)")) //nolint:errcheck
}

func (d *Daemon) handleToolRestore(enc *json.Encoder, name, version string) {
	enc.Encode(protocol.NewErrorMsg("the generated-tools tier is removed (adr/modular_nine.md §9.10)")) //nolint:errcheck
}

// handleProcessControl starts or stops a process as the operator, who may
// start any process: the start rule binds models, not the operator.
func (d *Daemon) handleProcessControl(enc *json.Encoder, id, action string) {
	if d.standing == nil {
		enc.Encode(protocol.NewErrorMsg("processes are not enabled here")) //nolint:errcheck
		return
	}
	var err error
	switch action {
	case "start":
		err = d.standing.StartProcess(id, ByOperator)
	case "stop":
		err = d.standing.StopProcess(id, ByOperator)
	default:
		err = fmt.Errorf("process control action %q is not \"start\" or \"stop\"", action)
	}
	if err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}
	done := map[string]string{"start": "started", "stop": "stopped"}[action]
	enc.Encode(protocol.NewTextMsg(protocol.TypeProcessControl, id+" "+done)) //nolint:errcheck
}

// handleProcessSend gives a live process a message from the operator.
func (d *Daemon) handleProcessSend(enc *json.Encoder, id, text string) {
	if d.standing == nil {
		enc.Encode(protocol.NewErrorMsg("processes are not enabled here")) //nolint:errcheck
		return
	}
	if err := d.standing.SendProcess(id, text, "the operator"); err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}
	enc.Encode(protocol.NewTextMsg(protocol.TypeProcessSend, fmt.Sprintf("sent to %s; it takes the message as its next trigger", id))) //nolint:errcheck
}

func processInfoOf(s ProcessStatus) protocol.ProcessInfo {
	out := protocol.ProcessInfo{
		ID: s.ID, Tool: s.Tool, Mode: s.Mode, State: s.State,
		StoppedBy: s.StoppedBy, StoppedAt: s.StoppedAt, Trigger: s.Trigger,
		Session: s.Session, Attached: s.Attached, Goal: s.Goal, ReportTo: s.ReportTo, Role: s.Role,
		BudgetTurns: s.Budget.Turns, BudgetTurnsPerDay: s.Budget.TurnsPerDay,
		BudgetTokens: s.Budget.Tokens, BudgetTokensPerDay: s.Budget.TokensPerDay,
		BudgetResetsAt: s.Budget.ResetsAt, Calls: s.Calls, Cycles: s.Cycles, Failures: s.Failures,
		LastError: s.LastError, LastCallAt: s.LastCallAt, NextAt: s.NextAt,
		Generated: s.Generated, Version: s.Version, Probation: s.Probation,
	}
	for _, e := range s.Recent {
		out.Recent = append(out.Recent, protocol.ProcessLogLine{
			At: e.At.UTC().Format(time.RFC3339), Outcome: e.Outcome, Detail: e.Detail,
		})
	}
	return out
}

// handleToolCall runs one tool once, for testing: a Go builtin through the
// core dispatcher, a plugin tool through the manager.
func (d *Daemon) handleToolCall(conn net.Conn, enc *json.Encoder, tool string, args json.RawMessage, liveState bool, token string) {
	if !d.toolAllowedOnConn(conn, tool, token) {
		enc.Encode(protocol.NewErrorMsg("llm_complete is only available to a registered agent-worker connection")) //nolint:errcheck
		return
	}
	ctx := context.Background()
	// A registered agent-worker's tool calls run through its own role-scoped,
	// gate-wrapped dispatcher — never the operator-wide core dispatcher, and
	// never a fallthrough: a tool outside the child's dispatcher is refused,
	// so the daemon stays the enforcement point even if the child process is
	// compromised (adr/agent-processes.md review finding 2). llm_complete is the
	// one exception: it stays on core, with streamed chunks journaled under the
	// worker's agent id.
	if agentID := d.workerAgentID(conn); agentID != "" {
		ctx = context.WithValue(ctx, workerAgentIDKey{}, agentID)
		if tool == llmCompleteToolName {
			ctx = context.WithValue(ctx, llmChunkJournalKey{}, llmChunkJournal(func(m protocol.Msg) {
				raw, _ := json.Marshal(m)
				if d.sink != nil {
					d.sink.Append(memory.SessionEvent{AgentID: agentID, Type: string(m.Type), Payload: raw, SpanID: "agent-worker"})
				}
				d.EmitProgress(agentID, m)
			}))
		} else {
			disp := d.workerDispatcher(agentID)
			if disp == nil || !disp.Has(tool) {
				enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("tool %q is outside this agent-worker's role scope", tool))) //nolint:errcheck
				return
			}
			cr, err := disp.Dispatch(ctx, tool, args)
			if err != nil {
				enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
				return
			}
			enc.Encode(protocol.NewTextMsg(protocol.TypeToolCall, cr.Output)) //nolint:errcheck
			return
		}
	}
	if d.core != nil && d.core.Has(tool) {
		cr, err := d.core.Dispatch(ctx, tool, args)
		if err != nil {
			enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
			return
		}
		enc.Encode(protocol.NewTextMsg(protocol.TypeToolCall, cr.Output)) //nolint:errcheck
		return
	}
	if d.mgr != nil {
		for _, p := range d.mgr.Running() {
			for _, t := range p.Tools {
				if t.Name == tool {
					cr, err := d.mgr.Call(ctx, p, tool, args)
					if err != nil {
						enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
						return
					}
					enc.Encode(protocol.NewTextMsg(protocol.TypeToolCall, cr.Output)) //nolint:errcheck
					return
				}
			}
		}
	}
	enc.Encode(protocol.NewErrorMsg(fmt.Sprintf("unknown tool: %s", tool))) //nolint:errcheck
}

// handleGrantsList returns the generated tier's capability picture: every grant in
// force with its source, and every request the agent has made.
func (d *Daemon) handleGrantsList(enc *json.Encoder) {
	if d.grants == nil {
		enc.Encode(protocol.NewErrorMsg("capability grants are unavailable: this daemon has no store")) //nolint:errcheck
		return
	}
	state, err := d.grants.State()
	if err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}
	payload, err := json.Marshal(state)
	if err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}
	enc.Encode(protocol.NewTextMsg(protocol.TypeGrantsList, string(payload))) //nolint:errcheck
}

// handleGrantsDecide settles a capability request, or revokes a grant in force.
//
// An approval or a revocation takes effect on this running daemon: the ceiling is
// recomputed from the store and installed on the host, and the generated catalog is
// re-projected against it. A tool that could not load for want of a capability
// becomes callable, and one that no longer fits stops being — both on the next turn,
// without a restart.
func (d *Daemon) handleGrantsDecide(enc *json.Encoder, r protocol.GrantsDecideReq) {
	if d.grants == nil {
		enc.Encode(protocol.NewErrorMsg("capability grants are unavailable: this daemon has no store")) //nolint:errcheck
		return
	}
	text, err := d.grants.Decide(context.Background(), r.ID, r.Action)
	if err != nil {
		enc.Encode(protocol.NewErrorMsg(err.Error())) //nolint:errcheck
		return
	}
	enc.Encode(protocol.NewTextMsg(protocol.TypeGrantsDecide, text)) //nolint:errcheck
}
