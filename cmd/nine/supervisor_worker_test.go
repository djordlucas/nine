package main

import (
	"bufio"
	"encoding/json"
	"net"
	"path/filepath"
	"testing"
	"time"

	"nine/internal/protocol"
)

func TestSupervisorWorkerArgs(t *testing.T) {
	if !supervisorWorkerArgs([]string{"supervisor-worker", "--socket", "x"}) {
		t.Error("not detected")
	}
	if supervisorWorkerArgs([]string{"indexer-worker"}) {
		t.Error("misdetected")
	}
}

// The supervisor child consumes supervisor journal events and nothing else
// (adr/agent-processes.md P4).
func TestRunSupervisorWorker(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "d.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close() //nolint:errcheck

	got := make(chan protocol.JournalEvent, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close() //nolint:errcheck
		sc := bufio.NewScanner(conn)
		sc.Buffer(make([]byte, 1024*1024), 1024*1024)
		enc := json.NewEncoder(conn)
		for sc.Scan() {
			var m protocol.Msg
			if json.Unmarshal(sc.Bytes(), &m) != nil || m.Type != protocol.TypeJournalFollow {
				continue
			}
			enc.Encode(protocol.NewJournalFollowMsg(9, 0)) //nolint:errcheck
			batch, _ := json.Marshal([]protocol.JournalEvent{
				{Seq: 8, AgentID: "a1", Type: "tool_end", Payload: json.RawMessage(`{}`)},
				{Seq: 9, AgentID: "a1", Type: "supervisor", SpanID: "gap_reported", Payload: json.RawMessage(`{"kind":"gap_reported"}`)},
			})
			enc.Encode(protocol.NewTextMsg(protocol.TypeJournalFollow, string(batch))) //nolint:errcheck
		}
	}()

	done := make(chan error, 1)
	go func() { done <- runSupervisorWorker(sock, func(ev protocol.JournalEvent) { got <- ev }) }()
	select {
	case ev := <-got:
		if ev.Type != "supervisor" || ev.SpanID != "gap_reported" {
			t.Fatalf("handled event = %+v, want the supervisor one", ev)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no supervisor event handled within 5s")
	}
}
