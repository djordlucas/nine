package runtime

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"net"

	"nine/internal/agent"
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

// handleAgentWorkerRegister binds the connection to the child's agent id,
// records its pid in the pid registry (swept at boot to reap orphans), and
// builds the child's role-scoped dispatcher via the builder-wired factory.
func (d *Daemon) handleAgentWorkerRegister(conn net.Conn, enc *json.Encoder, r protocol.AgentWorkerRegisterReq) {
	d.workerMu.Lock()
	d.workerConnAgent[conn] = r.AgentID
	d.workerAgentConn[r.AgentID] = conn
	d.workerPids[r.AgentID] = r.Pid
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
	conn := d.workerAgentConn[agentID]
	d.workerMu.Unlock()
	if conn == nil {
		return fmt.Errorf("agent-worker %s is not registered", agentID)
	}
	return json.NewEncoder(conn).Encode(protocol.NewWorkerTaskMsg(agentID, taskID, system, task, role))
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
// not registered as a worker — the operator plugin_call surface must not
// become a raw LLM pipe.
func (d *Daemon) toolAllowedOnConn(conn net.Conn, tool string) bool {
	if tool != llmCompleteToolName {
		return true
	}
	return d.workerAgentID(conn) != ""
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
	fn := d.workerResultFn
	if ch, ok := d.workerWaits[agentID]; ok {
		select {
		case ch <- r:
		default:
		}
		delete(d.workerWaits, agentID)
	}
	d.workerMu.Unlock()
	if fn != nil {
		fn(agentID, r.TaskID, r.Result, r.Status)
	}
	enc.Encode(protocol.NewOKMsg(agentID, "worker_result")) //nolint:errcheck
}
