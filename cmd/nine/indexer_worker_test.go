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

func TestIndexerWorkerArgs(t *testing.T) {
	if !indexerWorkerArgs([]string{"indexer-worker", "--socket", "x"}) {
		t.Error("not detected")
	}
	if indexerWorkerArgs([]string{"agent-worker"}) {
		t.Error("misdetected")
	}
}

// The indexer child follows the journal on one connection and forwards each
// turn_end to index_turn on another (adr/agent-processes.md P4).
func TestRunIndexerWorker(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "d.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close() //nolint:errcheck

	indexed := make(chan protocol.Msg, 1)
	go func() {
		var followConn, callConn net.Conn
		for i := 0; i < 2; i++ {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			if i == 0 {
				followConn = c
			} else {
				callConn = c
			}
		}
		// Call connection: register, then capture index_turn.
		go func() {
			sc := bufio.NewScanner(callConn)
			sc.Buffer(make([]byte, 1024*1024), 1024*1024)
			enc := json.NewEncoder(callConn)
			for sc.Scan() {
				var m protocol.Msg
				if json.Unmarshal(sc.Bytes(), &m) != nil {
					continue
				}
				switch m.Type {
				case protocol.TypeAgentWorkerRegister:
					enc.Encode(protocol.NewOKMsg(m.AgentID, "agent_worker")) //nolint:errcheck
				case protocol.TypeIndexTurn:
					indexed <- m
					enc.Encode(protocol.NewOKMsg(m.AgentID, "index_turn")) //nolint:errcheck
				}
			}
		}()
		// Follow connection: accept journal_follow, then stream one batch with
		// a turn_end event.
		sc := bufio.NewScanner(followConn)
		sc.Buffer(make([]byte, 1024*1024), 1024*1024)
		enc := json.NewEncoder(followConn)
		for sc.Scan() {
			var m protocol.Msg
			if json.Unmarshal(sc.Bytes(), &m) != nil || m.Type != protocol.TypeJournalFollow {
				continue
			}
			enc.Encode(protocol.NewJournalFollowMsg(7, 0)) //nolint:errcheck — any reply with type journal_follow
			batch, _ := json.Marshal([]protocol.JournalEvent{{
				Seq: 7, AgentID: "a1", Type: "turn_end", Payload: json.RawMessage(`{"result":"hi"}`),
			}})
			enc.Encode(protocol.NewTextMsg(protocol.TypeJournalFollow, string(batch))) //nolint:errcheck
		}
	}()

	done := make(chan error, 1)
	go func() { done <- runIndexerWorker(sock) }()
	select {
	case m := <-indexed:
		if m.AgentID != "a1" || m.Text != `{"result":"hi"}` {
			t.Fatalf("index_turn = %+v", m)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no index_turn forwarded within 5s")
	}
}
