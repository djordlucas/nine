package runtime

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"strings"
	"testing"

	"nine/internal/agent"
	"nine/internal/llm"
	"nine/internal/protocol"
)

func testQueue() *llm.Queue {
	return llm.NewQueue(llm.ProviderFunc(func(ctx context.Context, req llm.Request) (llm.Response, error) {
		return llm.Response{Text: "pong", StopReason: "end_turn"}, nil
	}), 1)
}

func TestLLMCompleteSubmitsToQueue(t *testing.T) {
	d := agent.New()
	q := testQueue()
	registerLLMCompleteTool(d, func() *llm.Queue { return q })

	args, _ := json.Marshal(llmCompleteArgs{
		System:   "you are a worker",
		Messages: []llm.Message{{Role: "user", Text: "ping"}},
	})
	cr, err := d.Dispatch(context.Background(), llmCompleteToolName, args)
	if err != nil {
		t.Fatalf("dispatch: %v", err)
	}
	var resp llm.Response
	if err := json.Unmarshal([]byte(cr.Output), &resp); err != nil {
		t.Fatalf("output is not an llm.Response: %v", err)
	}
	if resp.Text != "pong" || resp.StopReason != "end_turn" {
		t.Fatalf("resp = %+v", resp)
	}
}

func TestLLMCompleteRequiresMessages(t *testing.T) {
	d := agent.New()
	registerLLMCompleteTool(d, func() *llm.Queue { return testQueue() })
	if _, err := d.Dispatch(context.Background(), llmCompleteToolName, json.RawMessage(`{}`)); err == nil {
		t.Fatal("empty messages accepted")
	}
}

func TestLLMCompleteNoQueue(t *testing.T) {
	d := agent.New()
	registerLLMCompleteTool(d, func() *llm.Queue { return nil })
	args, _ := json.Marshal(llmCompleteArgs{Messages: []llm.Message{{Role: "user", Text: "x"}}})
	if _, err := d.Dispatch(context.Background(), llmCompleteToolName, args); err == nil || !strings.Contains(err.Error(), "no LLM queue") {
		t.Fatalf("err = %v, want no-queue error", err)
	}
}

func TestLLMCompleteGuardedByWorkerRegistration(t *testing.T) {
	d, _, server, enc := workerTestDaemon(t)
	core := agent.New()
	registerLLMCompleteTool(core, func() *llm.Queue { return testQueue() })
	d.core = core

	// Unregistered connection: refused.
	unreg, unregClient := net.Pipe()
	defer unreg.Close()       //nolint:errcheck
	defer unregClient.Close() //nolint:errcheck
	go io.Copy(io.Discard, unregClient) //nolint:errcheck
	if d.toolAllowedOnConn(unreg, llmCompleteToolName, "") {
		t.Fatal("llm_complete allowed on an unregistered connection")
	}

	// Registered worker connection: allowed.
	d.handleAgentWorkerRegister(server, enc, protocol.AgentWorkerRegisterReq{AgentID: "w1", Role: "executor", Pid: 1})
	if !d.toolAllowedOnConn(server, llmCompleteToolName, "") {
		t.Fatal("llm_complete refused on a registered worker connection")
	}
	// Other tools are unaffected by the guard.
	if !d.toolAllowedOnConn(unreg, "memory_get", "") {
		t.Fatal("memory_get refused on an unregistered connection")
	}
}

// llm_complete from a worker connection journals streamed chunks as events under
// the worker's agent id (adr/agent-processes.md §3).
func TestLLMCompleteJournalsChunks(t *testing.T) {
	d, sink, _, _ := workerTestDaemon(t)
	provider := llm.ProviderFunc(func(_ context.Context, req llm.Request) (llm.Response, error) {
		if req.OnChunk != nil {
			req.OnChunk("he")
			req.OnChunk("llo")
		}
		if req.OnThinkingChunk != nil {
			req.OnThinkingChunk("hmm")
		}
		return llm.Response{Text: "hello", StopReason: "end_turn"}, nil
	})
	core := agent.New()
	registerLLMCompleteTool(core, func() *llm.Queue { return llm.NewQueue(provider, 1) })
	d.core = core

	server, client := net.Pipe()
	t.Cleanup(func() { server.Close(); client.Close() }) //nolint:errcheck
	go io.Copy(io.Discard, client)                       //nolint:errcheck
	enc := json.NewEncoder(server)
	d.handleAgentWorkerRegister(server, enc, protocol.AgentWorkerRegisterReq{AgentID: "w1", Role: "executor", Pid: 1})

	args, _ := json.Marshal(llmCompleteArgs{Messages: []llm.Message{{Role: "user", Text: "hi"}}})
	d.handleToolCall(server, enc, llmCompleteToolName, args, false, "")

	var chunks []string
	for _, ev := range sink.events {
		if ev.AgentID != "w1" {
			t.Fatalf("event agent_id = %q, want w1", ev.AgentID)
		}
		if ev.Type == "response_chunk" || ev.Type == "thinking_chunk" {
			var m protocol.Msg
			json.Unmarshal(ev.Payload, &m)
			chunks = append(chunks, m.Text)
		}
	}
	if len(chunks) != 3 || chunks[0]+chunks[1] != "hello" || chunks[2] != "hmm" {
		t.Fatalf("chunks = %v, want [he llo hmm]", chunks)
	}
}
