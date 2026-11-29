package runtime

import (
	"encoding/json"
	"io"
	"net"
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
		workerPids:      make(map[string]int),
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
	if d.workerPids["w1"] != 4242 {
		t.Fatalf("pid registry = %d, want 4242", d.workerPids["w1"])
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

func TestWorkerResultCallsHook(t *testing.T) {
	d, _, conn, enc := workerTestDaemon(t)
	var gotAgent, gotTask, gotResult, gotStatus string
	d.SetWorkerResultFn(func(agentID, taskID, result, status string) {
		gotAgent, gotTask, gotResult, gotStatus = agentID, taskID, result, status
	})
	d.handleAgentWorkerRegister(conn, enc, protocol.AgentWorkerRegisterReq{AgentID: "w1", Role: "executor", Pid: 1})
	d.handleWorkerResult(conn, enc, protocol.WorkerResultReq{AgentID: "forged", TaskID: "task_1", Result: "42", Status: "done"})
	if gotAgent != "w1" || gotTask != "task_1" || gotResult != "42" || gotStatus != "done" {
		t.Fatalf("hook got (%q,%q,%q,%q)", gotAgent, gotTask, gotResult, gotStatus)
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
