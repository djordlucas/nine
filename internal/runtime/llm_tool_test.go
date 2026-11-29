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
