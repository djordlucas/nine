package runtime

import (
	"encoding/json"
	"io"
	"net"
	"strings"
	"testing"

	"nine/internal/memory"
	"nine/internal/protocol"
)

type fakeSink struct{ events []memory.SessionEvent }

func (f *fakeSink) Append(ev memory.SessionEvent) { f.events = append(f.events, ev) }
func (f *fakeSink) Close() error                  { return nil }

func workerTestDaemon(t *testing.T) (*Daemon, *fakeSink, net.Conn, *json.Encoder) {
	t.Helper()
	sink := &fakeSink{}
	d := &Daemon{
		sink:            sink,
		sessions:        make(map[string]*AgentWorker),
		workerConnAgent: make(map[net.Conn]string),
		workerConns:     make(map[net.Conn]*workerConn),
		workerAgentConn: make(map[string]*workerConn),
		workerRoles:     make(map[string]string),
		workerWaits:     make(map[string]chan protocol.WorkerResultReq),
	}
	// net.Pipe is synchronous: drain the client end so the daemon's
	// enc.Encode replies do not block.
	server, client := net.Pipe()
	t.Cleanup(func() { server.Close(); client.Close() }) //nolint:errcheck
	go io.Copy(io.Discard, client)                       //nolint:errcheck
	return d, sink, server, json.NewEncoder(server)
}

func TestAgentWorkerRegisterBindsConn(t *testing.T) {
	d, _, conn, enc := workerTestDaemon(t)
	d.handleAgentWorkerRegister(conn, enc, protocol.AgentWorkerRegisterReq{AgentID: "w1", Role: "executor", Pid: 4242})
	if got := d.workerAgentID(conn); got != "w1" {
		t.Fatalf("workerAgentID = %q, want w1", got)
	}
	d.workerMu.Lock()
	role := d.workerRoles["w1"]
	d.workerMu.Unlock()
	if role != "executor" {
		t.Fatalf("registered role = %q, want executor", role)
	}
}

func TestWorkerEventForcesAgentID(t *testing.T) {
	d, sink, conn, enc := workerTestDaemon(t)
	d.handleAgentWorkerRegister(conn, enc, protocol.AgentWorkerRegisterReq{AgentID: "w1", Role: "executor", Pid: 1})

	// The child claims another agent's id in the payload; the binding must win.
	ev := protocol.NewToolStartMsg("someone-else", "shell", "Shell", "core", nil)
	d.handleWorkerEvent(conn, enc, protocol.WorkerEventReq{Event: mustJSON(t, protocol.NewWorkerEventMsg(ev).Event)})

	if len(sink.events) != 1 {
		t.Fatalf("sink events = %d, want 1", len(sink.events))
	}
	if sink.events[0].AgentID != "w1" {
		t.Fatalf("journaled agent_id = %q, want w1 (forced from binding)", sink.events[0].AgentID)
	}
}

func TestWorkerEventRefusedBeforeRegister(t *testing.T) {
	d, sink, conn, enc := workerTestDaemon(t)
	ev := protocol.NewToolStartMsg("w1", "shell", "Shell", "core", nil)
	d.handleWorkerEvent(conn, enc, protocol.WorkerEventReq{Event: mustJSON(t, protocol.NewWorkerEventMsg(ev).Event)})
	if len(sink.events) != 0 {
		t.Fatal("event journaled from an unregistered connection")
	}
}

func TestWorkerResultDeliveredToWaiter(t *testing.T) {
	d, _, conn, enc := workerTestDaemon(t)
	d.handleAgentWorkerRegister(conn, enc, protocol.AgentWorkerRegisterReq{AgentID: "w1", Role: "executor", Pid: 1})
	wait := d.RegisterWorkerWait("w1")
	// The payload claims another agent's id; delivery is keyed by the binding.
	d.handleWorkerResult(conn, enc, protocol.WorkerResultReq{AgentID: "forged", TaskID: "task_1", Result: "42", Status: "done"})
	select {
	case r := <-wait:
		if r.TaskID != "task_1" || r.Result != "42" || r.Status != "done" {
			t.Fatalf("waiter got (%q,%q,%q)", r.TaskID, r.Result, r.Status)
		}
	default:
		t.Fatal("result not delivered to the registered waiter")
	}
}

func mustJSON(t *testing.T, m json.RawMessage) json.RawMessage {
	t.Helper()
	var v any
	if err := json.Unmarshal(m, &v); err != nil {
		t.Fatalf("bad json: %v", err)
	}
	return m
}

// TestSupervisorEventVerbRunsReaction: a supervisor_event forwarded by a P4
// supervisor-worker child runs the daemon-side reaction, with the journal seq
// carried as the dedup key (R-SUP.6).
func TestSupervisorEventVerbRunsReaction(t *testing.T) {
	d, _, _, enc := workerTestDaemon(t)

	var notes []string
	sup := NewSupervisor(0)
	sup.SetReactions(Reactions{
		Notify: func(dedupKey, agentID, text string) { notes = append(notes, dedupKey+"|"+agentID+"|"+text) },
	})
	d.ConfigureSupervisor(sup)

	d.handleSupervisorEvent(enc, protocol.SupervisorEventReq{
		Seq: 42, AgentID: "conv-1", Kind: string(EventGapReported), Payload: "no http fetch tool",
	})
	if len(notes) != 1 {
		t.Fatalf("reactions fired %d times, want 1: %v", len(notes), notes)
	}
	if !strings.Contains(notes[0], "supervisor-42") || !strings.Contains(notes[0], "no http fetch tool") {
		t.Errorf("note = %q, want dedup key supervisor-42 and the gap payload", notes[0])
	}

	// No supervisor wired: the verb errors instead of panicking.
	d2, _, _, enc2 := workerTestDaemon(t)
	d2.handleSupervisorEvent(enc2, protocol.SupervisorEventReq{Seq: 1, AgentID: "a", Kind: string(EventAgentCompletes)})
}
