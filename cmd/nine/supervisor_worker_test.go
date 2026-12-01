package main

import (
	"bufio"
	"encoding/json"
	"net"
	"os"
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

// In production (handle == nil) the child does not react locally: it forwards
// each journaled supervisor event to the daemon's supervisor_event verb, which
// runs the reaction daemon-side (R-SUP.7).
func TestRunSupervisorWorkerForwardsViaVerb(t *testing.T) {
	// Short path: unix socket paths cap at ~104 chars and t.TempDir() alone
	// can exceed that under a long test name.
	dir, err := os.MkdirTemp("", "sw")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir) //nolint:errcheck
	sock := filepath.Join(dir, "s")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close() //nolint:errcheck

	forwarded := make(chan protocol.Msg, 1)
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
			if json.Unmarshal(sc.Bytes(), &m) != nil {
				continue
			}
			switch m.Type {
			case protocol.TypeJournalFollow:
				enc.Encode(protocol.NewJournalFollowMsg(9, 0)) //nolint:errcheck
				batch, _ := json.Marshal([]protocol.JournalEvent{
					{Seq: 9, AgentID: "a1", Type: "supervisor", Payload: json.RawMessage(`{"kind":"gap_reported","payload":"no http fetch"}`)},
				})
				enc.Encode(protocol.NewTextMsg(protocol.TypeJournalFollow, string(batch))) //nolint:errcheck
			case protocol.TypeSupervisorEvent:
				forwarded <- m
				enc.Encode(protocol.NewOKMsg(m.AgentID, "supervisor_event")) //nolint:errcheck
			}
		}
	}()

	done := make(chan error, 1)
	go func() { done <- runSupervisorWorker(sock, nil) }()
	select {
	case m := <-forwarded:
		if m.AgentID != "a1" || m.After != 9 {
			t.Errorf("forwarded msg agent/after = %q/%d, want a1/9", m.AgentID, m.After)
		}
		var body struct {
			Kind    string `json:"kind"`
			Payload string `json:"payload"`
		}
		if err := json.Unmarshal([]byte(m.Text), &body); err != nil || body.Kind != "gap_reported" || body.Payload != "no http fetch" {
			t.Errorf("forwarded body = %q (err %v), want kind gap_reported + payload", m.Text, err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no supervisor_event forwarded within 5s")
	}
}
