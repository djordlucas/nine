package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"

	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"nine/internal/agent"
	"nine/internal/proc"
	"nine/internal/subscribers"
	"nine/internal/memory"
	"nine/internal/protocol"
)

// Agent-worker channel handlers (adr/agent-processes.md §3): a spawned
// `nine agent-worker` child connects to the daemon socket, registers its
// agent id and pid, streams progress events, and delivers its final result.
// The connection binding set at register is the authority for agent_id on
// everything the child sends afterward — the payload's own agent_id is never
// trusted, so a child cannot forge another agent's journal rows.

// WorkerSpawner is the daemon surface the agent builder uses to run a sub-agent
// as a child process (adr/agent-processes.md §3, §7 P1). The Daemon implements it.
type WorkerSpawner interface {
	// SocketPath is the daemon unix socket children connect to.
	SocketPath() string
	// WorkerRegistered reports whether a child has registered its agent id.
	WorkerRegistered(agentID string) bool
	// SendWorkerTask delivers one run on the child's registered connection.
	SendWorkerTask(agentID, taskID, system, task, role string) error
	// RegisterWorkerWait returns a channel that receives the child's final
	// worker_result for agentID.
	RegisterWorkerWait(agentID string) <-chan protocol.WorkerResultReq
}

// workerConn is a registered worker's connection with its encoder guarded by a
// mutex, so the dispatch loop and out-of-band writers (e.g. a resolved
// worker_ask) can both send safely.
type workerConn struct {
	net.Conn
	mu  sync.Mutex
	enc *json.Encoder
}

func (w *workerConn) write(m protocol.Msg) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.enc.Encode(m) //nolint:errcheck
}

// handleAgentWorkerRegister binds the connection to the child's agent id,
// records its pid in the pid registry (swept at boot to reap orphans), and
// builds the child's role-scoped dispatcher via the builder-wired factory.
func (d *Daemon) handleAgentWorkerRegister(conn net.Conn, enc *json.Encoder, r protocol.AgentWorkerRegisterReq) {
	d.workerMu.Lock()
	// Rebind cleanly: if this connection was bound to another agent id, that
	// binding dies with it (its tokens too); if the agent id was bound to a
	// different connection, that connection loses its binding, so its later
	// close cannot tear down this registration.
	if prev, ok := d.workerConnAgent[conn]; ok && prev != r.AgentID {
		if wc := d.workerAgentConn[prev]; wc == d.workerConns[conn] {
			delete(d.workerAgentConn, prev)
		}
		delete(d.workerRoles, prev)
		if d.registry != nil {
			_ = d.registry.WorkerTokenRevokeAgent(prev)
		}
	}
	if old, ok := d.workerAgentConn[r.AgentID]; ok && old != nil && old.Conn != conn {
		delete(d.workerConnAgent, old.Conn)
	}
	d.workerConnAgent[conn] = r.AgentID
	d.workerAgentConn[r.AgentID] = d.workerConns[conn]
	d.workerRoles[r.AgentID] = r.Role
	fn := d.workerDispatcherFn
	d.workerMu.Unlock()
	if fn != nil {
		if disp := fn(r.AgentID, r.Role, r.ParentID); disp != nil {
			d.workerMu.Lock()
			d.workerDispatchers[r.AgentID] = disp
			d.workerMu.Unlock()
		}
	}
	slog.Info("agent_worker_register", "agent_id", r.AgentID, "role", r.Role, "parent", r.ParentID, "pid", r.Pid)
	enc.Encode(protocol.NewOKMsg(r.AgentID, "agent_worker")) //nolint:errcheck
}

// workerDispatcher returns the per-child dispatcher for a registered worker,
// or nil for ordinary connections (which use the operator core dispatcher).
func (d *Daemon) workerDispatcher(agentID string) *agent.Dispatcher {
	d.workerMu.Lock()
	defer d.workerMu.Unlock()
	return d.workerDispatchers[agentID]
}

// workerPidDir is where agent-worker pidfiles live: beside the daemon socket,
// in a workers/ subdirectory. The daemon owns that directory's lifecycle —
// at boot every pidfile in it belongs to a crashed daemon, so its pid is an
// orphan to reap (adr/agent-processes.md §5).
func workerPidDir(socketPath string) string {
	return filepath.Join(filepath.Dir(socketPath), "workers")
}

// sweepWorkerPids reaps orphan agent-worker children of a crashed daemon: each
// pidfile's pid is SIGTERM'd (SIGKILL after proc.StopGrace, polled — the orphan
// is not our child, so Wait is meaningless here) if still alive, and the file
// removed either way. It returns the agent ids whose pidfiles were present —
// every one of them belonged to the previous daemon instance, so any board
// task they claimed is requeued. Best-effort: unreadable dirs and dead pids
// are logged and skipped. A pid whose /proc cmdline is readable and does not
// look like a worker is left alone (pid reuse must not kill an innocent
// process), but its file is still removed and its id still requeued.
func (d *Daemon) sweepWorkerPids() []string {
	dir := workerPidDir(d.socketPath)
	entries, err := os.ReadDir(dir)
	if err != nil {
		if !os.IsNotExist(err) {
			slog.Warn("worker pid sweep: read dir", "dir", dir, "err", err)
		}
		return nil
	}
	var orphans []string
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".pid") {
			continue
		}
		path := filepath.Join(dir, e.Name())
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
		if err != nil || pid <= 0 {
			os.Remove(path) //nolint:errcheck
			continue
		}
		orphans = append(orphans, strings.TrimSuffix(e.Name(), ".pid"))
		if pidAlive(pid) {
			if !pidLooksLikeWorker(pid) {
				slog.Warn("worker pid sweep: pid does not look like a worker, not signaling (pid reuse?)", "pid", pid, "file", e.Name())
			} else {
				slog.Info("reaping orphan worker from previous daemon", "pid", pid, "file", e.Name())
				_ = syscall.Kill(pid, syscall.SIGTERM)
				if !waitPidExit(pid, proc.StopGrace) {
					_ = syscall.Kill(pid, syscall.SIGKILL)
					waitPidExit(pid, 5*time.Second)
				}
			}
		}
		os.Remove(path) //nolint:errcheck
	}
	return orphans
}

// pidAlive reports whether pid names a live process.
func pidAlive(pid int) bool {
	return syscall.Kill(pid, syscall.Signal(0)) == nil
}

// waitPidExit polls until pid is gone or the budget expires.
func waitPidExit(pid int, budget time.Duration) bool {
	deadline := time.Now().Add(budget)
	for time.Now().Before(deadline) {
		if !pidAlive(pid) {
			return true
		}
		time.Sleep(25 * time.Millisecond)
	}
	return !pidAlive(pid)
}

// pidLooksLikeWorker is the pid-reuse guard for the boot sweep: on Linux the
// cmdline of a real worker child always contains its `-worker` subcommand. When
// /proc is unreadable (non-Linux) it stays permissive and returns true.
func pidLooksLikeWorker(pid int) bool {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid))
	if err != nil {
		return true
	}
	return strings.Contains(strings.ReplaceAll(string(raw), "\x00", " "), "-worker")
}

// requeueOrphanClaims puts board tasks claimed by dead agent-workers back to
// queued, clearing the claim (adr/agent-processes.md §5: a crashed worker never
// strands a task as running forever). Tasks claimed by anyone else are
// untouched.
func (d *Daemon) requeueOrphanClaims(orphanIDs []string) {
	if d.registry == nil || len(orphanIDs) == 0 {
		return
	}
	dead := make(map[string]bool, len(orphanIDs))
	for _, id := range orphanIDs {
		dead[id] = true
	}
	// Page through all running tasks; a single capped list could miss claims.
	for offset := 0; ; offset += 1000 {
		tasks, err := d.registry.BoardTaskList(memory.BoardRunning, 1000, offset)
		if err != nil {
			slog.Warn("requeue orphan claims: list running tasks", "err", err)
			return
		}
		for _, t := range tasks {
			if t.ClaimedBy == "" || !dead[t.ClaimedBy] {
				continue
			}
			queued := memory.BoardQueued
			clear := ""
			if _, _, err := d.registry.BoardTaskUpdate(t.ID, memory.BoardTaskPatch{Status: &queued, Claimed: &clear}); err != nil {
				slog.Warn("requeue orphan claim", "task", t.ID, "err", err)
				continue
			}
			slog.Info("requeued board task claimed by dead agent-worker", "task", t.ID, "claimed_by", t.ClaimedBy)
		}
		if len(tasks) < 1000 {
			return
		}
	}
}

// writeWorkerPid records a spawned child's pid so the next daemon boot can reap
// it if this daemon crashes (adr/agent-processes.md §5).
func writeWorkerPid(socketPath, agentID string, pid int) {
	dir := workerPidDir(socketPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		slog.Warn("worker pidfile: mkdir", "dir", dir, "err", err)
		return
	}
	path := filepath.Join(dir, proc.SocketSafe(agentID)+".pid")
	if err := os.WriteFile(path, []byte(strconv.Itoa(pid)), 0o600); err != nil {
		slog.Warn("worker pidfile: write", "path", path, "err", err)
	}
}

// WorkerRegistered reports whether an agent-worker child has registered.
func (d *Daemon) WorkerRegistered(agentID string) bool {
	d.workerMu.Lock()
	defer d.workerMu.Unlock()
	_, ok := d.workerAgentConn[agentID]
	return ok
}

// SendWorkerTask delivers one run to a registered agent-worker child.
func (d *Daemon) SendWorkerTask(agentID, taskID, system, task, role string) error {
	d.workerMu.Lock()
	wc := d.workerAgentConn[agentID]
	d.workerMu.Unlock()
	if wc == nil {
		return fmt.Errorf("agent-worker %s is not registered", agentID)
	}
	wc.write(protocol.NewWorkerTaskMsg(agentID, taskID, system, task, role))
	return nil
}

// RegisterWorkerWait returns a channel that receives the next worker_result
// from the given agent-worker. One wait per child: each run has its own subID.
func (d *Daemon) RegisterWorkerWait(agentID string) <-chan protocol.WorkerResultReq {
	d.workerMu.Lock()
	defer d.workerMu.Unlock()
	ch := make(chan protocol.WorkerResultReq, 1)
	d.workerWaits[agentID] = ch
	return ch
}

// workerAgentID resolves the agent id a connection registered with, or "" if
// it never did. worker_event and worker_result refuse unregistered
// connections rather than trusting the payload's agent_id.
func (d *Daemon) workerAgentID(conn net.Conn) string {
	d.workerMu.Lock()
	defer d.workerMu.Unlock()
	return d.workerConnAgent[conn]
}

// toolAllowedOnConn gates process-only tools by connection: llm_complete is
// the daemon-side LLM entry point for agent-worker children
// (adr/agent-processes.md Q1), so it is refused on any connection that has
// neither registered as a worker nor presented a live scoped worker token —
// the operator plugin_call surface must not become a raw LLM pipe.
func (d *Daemon) toolAllowedOnConn(conn net.Conn, tool, token string) bool {
	if tool != llmCompleteToolName {
		return true
	}
	return d.workerVerbAllowed(conn, token)
}

// handleWorkerEvent appends one progress/journal event from an agent-worker
// child: forced onto the child's agent id, journaled durably, and fanned out
// to the agent's live progress stream — the journal is the sink.
func (d *Daemon) handleWorkerEvent(conn net.Conn, enc *json.Encoder, r protocol.WorkerEventReq) {
	agentID := d.workerAgentID(conn)
	if agentID == "" {
		enc.Encode(protocol.NewErrorMsg("worker_event before agent_worker_register")) //nolint:errcheck
		return
	}
	var ev protocol.Msg
	if err := json.Unmarshal(r.Event, &ev); err != nil {
		enc.Encode(protocol.NewErrorMsg("worker_event: invalid event: "+err.Error())) //nolint:errcheck
		return
	}
	ev.AgentID = agentID
	raw, _ := json.Marshal(ev)
	if d.sink != nil {
		d.sink.Append(memory.SessionEvent{
			AgentID: agentID, Turn: 0, SpanID: "agent-worker", Type: string(ev.Type), Payload: raw,
		})
	}
	d.EmitProgress(agentID, ev)
	enc.Encode(protocol.NewOKMsg(agentID, "worker_event")) //nolint:errcheck
}

// handleWorkerResult delivers an agent-worker child's final answer. The
// builder wires workerResultFn to complete the board task and notify the
// spawner; the daemon itself journals the outcome.
func (d *Daemon) handleWorkerResult(conn net.Conn, enc *json.Encoder, r protocol.WorkerResultReq) {
	agentID := d.workerAgentID(conn)
	if agentID == "" {
		enc.Encode(protocol.NewErrorMsg("worker_result before agent_worker_register")) //nolint:errcheck
		return
	}
	slog.Info("worker_result", "agent_id", agentID, "task", r.TaskID, "status", r.Status, "result_len", len(r.Result))
	d.workerMu.Lock()
	if ch, ok := d.workerWaits[agentID]; ok {
		select {
		case ch <- r:
		default:
		}
		delete(d.workerWaits, agentID)
	}
	d.workerMu.Unlock()
	enc.Encode(protocol.NewOKMsg(agentID, "worker_result")) //nolint:errcheck
}

// defaultWorkerTokenTTL bounds a minted worker token when the request names no
// ttl, and maxWorkerTokenTTL caps one that does (adr/agent-processes.md Q5:
// tokens are short-lived, never open-ended).
const (
	defaultWorkerTokenTTL = time.Hour
	maxWorkerTokenTTL     = 24 * time.Hour
)

// handleWorkerToken mints a scoped, short-lived bearer token for API access.
// Only a registered agent-worker connection may mint, and only for its own
// bound agent id, with the role it registered under — an ordinary socket
// client must not be able to mint a token that the API bearer check accepts.
// The raw token is returned once; only its sha256 is stored in the registry.
func (d *Daemon) handleWorkerToken(conn net.Conn, enc *json.Encoder, r protocol.WorkerTokenReq) {
	d.workerMu.Lock()
	bound := d.workerConnAgent[conn]
	role := d.workerRoles[bound]
	d.workerMu.Unlock()
	if bound == "" || r.AgentID != bound {
		enc.Encode(protocol.NewErrorMsg("worker_token: only a registered agent-worker connection can mint a token for its own agent id")) //nolint:errcheck
		return
	}
	if role == "" {
		role = r.Role
	}
	if d.registry == nil {
		enc.Encode(protocol.NewErrorMsg("worker_token: no registry store wired")) //nolint:errcheck
		return
	}
	ttl := time.Duration(r.TTL) * time.Second
	if ttl <= 0 {
		ttl = defaultWorkerTokenTTL
	} else if ttl > maxWorkerTokenTTL {
		ttl = maxWorkerTokenTTL
	}
	raw, err := d.registry.WorkerTokenCreate(bound, role, ttl)
	if err != nil {
		enc.Encode(protocol.NewErrorMsg("worker_token: "+err.Error())) //nolint:errcheck
		return
	}
	enc.Encode(protocol.NewTextMsg(protocol.TypeWorkerToken, raw)) //nolint:errcheck
}

// handleWorkerTokenValidate reports a raw token's scope as JSON, or an error
// when it is not a live worker token. The API server's bearer check calls this
// when the configured [api].auth_token does not match.
func (d *Daemon) handleWorkerTokenValidate(enc *json.Encoder, r protocol.WorkerTokenValidateReq) {
	if d.registry == nil {
		enc.Encode(protocol.NewErrorMsg("worker_token_validate: no registry store wired")) //nolint:errcheck
		return
	}
	info, ok, err := d.registry.WorkerTokenValidate(r.Token)
	if err != nil {
		enc.Encode(protocol.NewErrorMsg("worker_token_validate: "+err.Error())) //nolint:errcheck
		return
	}
	if !ok {
		enc.Encode(protocol.NewErrorMsg("invalid or expired worker token")) //nolint:errcheck
		return
	}
	raw, _ := json.Marshal(map[string]any{"agent_id": info.AgentID, "role": info.Role})
	enc.Encode(protocol.NewTextMsg(protocol.TypeWorkerTokenValidate, string(raw))) //nolint:errcheck
}

// handleWorkerAsk raises a human question on behalf of an agent-worker child:
// the pending request is owned by the parent session named in the ask (or the
// child itself when none), so a human watching that session answers it. The
// daemon replies ok at once and delivers the worker_answer on the same
// connection when the HITL coordinator resolves it (adr/agent-processes.md P2).
func (d *Daemon) handleWorkerAsk(conn net.Conn, enc *json.Encoder, r protocol.WorkerAskReq) {
	agentID := d.workerAgentID(conn)
	if agentID == "" {
		enc.Encode(protocol.NewErrorMsg("worker_ask before agent_worker_register")) //nolint:errcheck
		return
	}
	if d.hitl == nil {
		enc.Encode(protocol.NewErrorMsg("worker_ask: HITL not wired")) //nolint:errcheck
		return
	}
	owner := r.ParentID
	if owner == "" {
		owner = agentID
	}
	d.workerMu.Lock()
	wc := d.workerAgentConn[agentID]
	d.workerMu.Unlock()
	if wc == nil {
		enc.Encode(protocol.NewErrorMsg("worker_ask: worker connection gone")) //nolint:errcheck
		return
	}
	slog.Info("worker_ask", "agent_id", agentID, "owner", owner, "question", r.Question)
	enc.Encode(protocol.NewOKMsg(agentID, "worker_ask")) //nolint:errcheck
	go func() {
		ans, err := d.hitl.AskFrom(context.Background(), agentID, owner, "agent-worker (process)", r.Question, r.Options)
		if err != nil {
			wc.write(protocol.NewErrorMsg("worker_ask: " + err.Error()))
			return
		}
		wc.write(protocol.NewWorkerAnswerMsg("", ans))
	}()
}

// handleIndexTurn runs the daemon-side related-session indexing for one
// completed turn (adr/agent-processes.md P4): the indexer child process follows
// the journal and forwards turn_end events here, so the embedder and the store
// stay single-owner. Guarded like llm_complete: a registered worker connection
// or a live scoped worker token.
func (d *Daemon) handleIndexTurn(conn net.Conn, enc *json.Encoder, r protocol.IndexTurnReq) {
	if !d.workerVerbAllowed(conn, r.Token) {
		enc.Encode(protocol.NewErrorMsg("index_turn is only available to a registered agent-worker or a live scoped token")) //nolint:errcheck
		return
	}
	if d.embedder == nil || d.registry == nil {
		enc.Encode(protocol.NewErrorMsg("index_turn: no embedder or registry wired")) //nolint:errcheck
		return
	}
	var p struct {
		Seq    int64  `json:"seq"`
		Result string `json:"result"`
	}
	if err := json.Unmarshal(r.Payload, &p); err != nil {
		enc.Encode(protocol.NewErrorMsg("index_turn: bad payload: "+err.Error())) //nolint:errcheck
		return
	}
	idx := subscribers.NewRelatedIndexer(d.registry, d.embedder)
	payload, _ := json.Marshal(map[string]any{"result": p.Result})
	err := idx.Handle(context.Background(), memory.SessionEvent{
		AgentID: r.AgentID, Seq: p.Seq, Type: "turn_end", Payload: payload,
	})
	if err != nil {
		slog.Warn("index_turn", "agent_id", r.AgentID, "err", err)
		enc.Encode(protocol.NewErrorMsg("index_turn: "+err.Error())) //nolint:errcheck
		return
	}
	enc.Encode(protocol.NewOKMsg(r.AgentID, "index_turn")) //nolint:errcheck
}

// handleSupervisorEvent runs the daemon-side reaction for one supervisor event
// forwarded by a P4 `nine supervisor-worker` child (adr/agent-processes.md P4).
// The unix socket is the trust boundary (local, no auth), so no worker binding
// is required — same as the operator verbs. The journal seq rides along so the
// reaction dedups at-least-once redelivery (R-SUP.1/R-SUP.6).
func (d *Daemon) handleSupervisorEvent(enc *json.Encoder, r protocol.SupervisorEventReq) {
	if d.supervisor == nil {
		enc.Encode(protocol.NewErrorMsg("no supervisor wired")) //nolint:errcheck
		return
	}
	payload, _ := json.Marshal(map[string]any{
		"kind":     r.Kind,
		"agent_id": r.AgentID,
		"payload":  r.Payload,
	})
	err := d.supervisor.Handle(context.Background(), memory.SessionEvent{
		Seq: r.Seq, AgentID: r.AgentID, Type: "supervisor", Payload: payload,
	})
	if err != nil {
		enc.Encode(protocol.NewErrorMsg("supervisor_event: "+err.Error())) //nolint:errcheck
		return
	}
	enc.Encode(protocol.NewOKMsg(r.AgentID, "supervisor_event")) //nolint:errcheck
}

// workerVerbAllowed reports whether the connection may use a worker-only verb
// (llm_complete, index_turn): a registered worker connection, or a live scoped
// worker token for external callers (P2/P4).
func (d *Daemon) workerVerbAllowed(conn net.Conn, token string) bool {
	if d.workerAgentID(conn) != "" {
		return true
	}
	if token != "" && d.registry != nil {
		_, ok, err := d.registry.WorkerTokenValidate(token)
		return err == nil && ok
	}
	return false
}
