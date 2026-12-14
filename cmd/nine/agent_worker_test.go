package main

import (
	"bufio"
	"encoding/json"
	"net"
	"path/filepath"
	"testing"

	"nine/internal/llm"
	"nine/internal/protocol"
	"nine/internal/worker"
)

func TestAgentWorkerArgs(t *testing.T) {
	if !agentWorkerArgs([]string{"agent-worker", "--socket", "x"}) {
		t.Error("agent-worker not detected")
	}
	if agentWorkerArgs([]string{"daemon"}) {
		t.Error("daemon misdetected as agent-worker")
	}
}

// TestRunAgentWorkerEndToEnd drives the worker loop against a minimal fake
// daemon over a real unix socket: register → ok + worker_task, list_tools →
// one tool, tool_call llm_complete → a canned llm.Response, worker_event → ok,
// and the final worker_result is captured and asserted.
func TestRunAgentWorkerEndToEnd(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "d.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close() //nolint:errcheck

	done := make(chan protocol.Msg, 1)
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
			if err := json.Unmarshal(sc.Bytes(), &m); err != nil {
				continue
			}
			switch m.Type {
			case protocol.TypeAgentWorkerRegister:
				enc.Encode(protocol.NewOKMsg(m.AgentID, "agent_worker"))                                  //nolint:errcheck
				enc.Encode(protocol.NewWorkerTaskMsg(m.AgentID, "task_1", "You are a test worker.", "say pong", "executor")) //nolint:errcheck
			case protocol.TypeListTools:
				tools := []protocol.ToolSummary{{Plugin: "core", Name: "noop", Description: "does nothing", InputSchema: json.RawMessage(`{"type":"object"}`)}}
				raw, _ := json.Marshal(tools)
				enc.Encode(protocol.NewTextMsg(protocol.TypeListTools, string(raw))) //nolint:errcheck
			case protocol.TypeToolCall:
				if m.ToolName == "llm_complete" {
					resp, _ := json.Marshal(llm.Response{Text: "pong", StopReason: "end_turn"})
					enc.Encode(protocol.NewTextMsg(protocol.TypeToolCall, string(resp))) //nolint:errcheck
				} else {
					enc.Encode(protocol.NewTextMsg(protocol.TypeToolCall, "ok")) //nolint:errcheck
				}
			case protocol.TypeWorkerEvent:
				enc.Encode(protocol.NewOKMsg("w1", "worker_event")) //nolint:errcheck
			case protocol.TypeWorkerResult:
				enc.Encode(protocol.NewOKMsg("w1", "worker_result")) //nolint:errcheck
				done <- m
				return
			}
		}
	}()

	cl, err := protocol.Connect(sock)
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close() //nolint:errcheck
	if err := worker.Run(cl, "w1", "executor", ""); err != nil {
		t.Fatalf("worker.Run: %v", err)
	}
	select {
	case m := <-done:
		if m.ID != "task_1" || m.Status != "done" || m.Text != "pong" {
			t.Fatalf("worker_result = %+v, want task_1/done/pong", m)
		}
	default:
		t.Fatal("fake daemon never received worker_result")
	}
}

func TestApplyWorkerRlimitsUnset(t *testing.T) {
	t.Setenv("NINE_AGENT_WORKER_MAX_AS_MB", "")
	if err := applyWorkerRlimits(); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NINE_AGENT_WORKER_MAX_AS_MB", "garbage")
	if err := applyWorkerRlimits(); err != nil {
		t.Fatalf("garbage value should be ignored, got %v", err)
	}
}
