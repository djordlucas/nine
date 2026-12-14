// Package worker runs one spawned sub-agent loop on behalf of the daemon —
// adr/agent-processes.md (OS process children) and adr/wasm-agents.md (wasm
// modules bridged by the wasm-runner). It registers on the daemon, takes
// one worker_task, and runs it with every tool call and the LLM call
// forwarded over the protocol client; the daemon stays the single owner of
// the store, the queue and the enforcement points.
package worker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"

	"nine/internal/agent"
	ninectx "nine/internal/context"
	"nine/internal/llm"
	"nine/internal/protocol"
)

// Run executes a single worker task over cl and reports the result back. cl
// may be a socket client (process children) or an IO client bridged to the
// daemon socket by the wasm-runner (wasm modules).
func Run(cl *protocol.Client, agentID, role, parentID string) error {
	if err := cl.RegisterAgentWorker(agentID, role, parentID, os.Getpid()); err != nil {
		return fmt.Errorf("register: %w", err)
	}
	task, err := cl.Recv()
	if err != nil {
		return fmt.Errorf("waiting for task: %w", err)
	}
	if task.Type != protocol.TypeWorkerTask {
		return fmt.Errorf("expected worker_task, got %q", task.Type)
	}

	// Every tool the daemon advertises becomes a forwarding handler over the
	// client; the daemon's dispatcher (role-scoped, gated, store-bound) runs
	// the real one. The worker implements no tool itself.
	tools, err := cl.ListTools()
	if err != nil {
		return fmt.Errorf("list tools: %w", err)
	}
	d := agent.New()
	defs := make([]ninectx.ToolWithVector, 0, len(tools)+1)
	advertised := make(map[string]bool, len(tools))
	for _, t := range tools {
		name := t.Name
		advertised[name] = true
		d.InjectHandler(name, func(_ context.Context, args json.RawMessage) (string, error) {
			return cl.CallTool(name, args, false)
		})
		defs = append(defs, ninectx.ToolWithVector{Tool: llm.ToolDef{
			Name: t.Name, Description: t.Description, InputSchema: t.InputSchema,
		}})
	}
	// Children get ask_human mapped onto the worker_ask wire verb: the
	// question is owned by the parent session, which is where a human answers
	// it (adr/agent-processes.md P2). The daemon never sees this tool call —
	// the worker intercepts it here.
	if !advertised["ask_human"] {
		defs = append(defs, ninectx.ToolWithVector{Tool: agent.AskHumanDef})
	}
	d.InjectHandler("ask_human", func(_ context.Context, args json.RawMessage) (string, error) {
		var req struct {
			Question string   `json:"question"`
			Options  []string `json:"options"`
		}
		if err := json.Unmarshal(args, &req); err != nil {
			return "", fmt.Errorf("ask_human: %w", err)
		}
		if strings.TrimSpace(req.Question) == "" {
			return "", errors.New("ask_human: question is required")
		}
		return cl.AskWorker(req.Question, req.Options, parentID)
	})

	loop := agent.NewLoop(agent.Config{
		SessionID:  agentID,
		Role:       role,
		SystemCore: task.System,
		Priority:   llm.PriorityBackground,
		Tools:      defs,
		PlanMode:   "off",
	}, ninectx.New(ninectx.Config{Budget: 100_000}), llm.NewQueue(wireProvider{cl}, 1), d)

	// Progress events stream back to the daemon's journal sink, forced onto
	// this worker's agent id there.
	emit := func(m protocol.Msg) {
		if err := cl.SendWorkerEvent(m); err != nil {
			fmt.Fprintln(os.Stderr, "worker: send event:", err)
		}
	}
	loop.SetHooks(agent.Hooks{
		OnContextUpdate: func(used, budget int) { emit(protocol.NewContextUpdateMsg(agentID, used, budget)) },
		OnToolStart: func(name, displayName, backend string, input json.RawMessage) {
			emit(protocol.NewToolStartMsg(agentID, name, displayName, backend, input))
		},
		OnToolEnd: func(name, displayName, backend string, input json.RawMessage, out agent.ToolOutcome) {
			emit(protocol.NewToolEndMsg(agentID, name, displayName, backend, input, out.Output))
		},
		OnChunk:          func(chunk string) { emit(protocol.NewResponseChunkMsg(agentID, chunk)) },
		OnThinkingChunk:  func(chunk string) { emit(protocol.NewThinkingChunkMsg(agentID, chunk)) },
		OnThinking:       func(n int, think bool) { emit(protocol.NewThinkingMsg(agentID, n, think)) },
		OnStage:          func(label string) { emit(protocol.NewStageMsg(agentID, label)) },
		OnPlanStart:      func() { emit(protocol.NewPlanStartMsg(agentID)) },
		OnPlanEnd:        func() { emit(protocol.NewPlanEndMsg(agentID)) },
	})

	result, runErr := loop.Run(context.Background(), task.Text)
	status := "done"
	if runErr != nil {
		status = "failed"
		result = runErr.Error()
	}
	return cl.SendWorkerResult(task.ID, result, status)
}

// wireProvider is an llm.Provider that forwards completions to the daemon's
// llm_complete tool, so the worker's calls enter the daemon's single llm.Queue
// (adr/agent-processes.md Q1). Streamed-chunk callbacks cannot cross the wire;
// the final response is returned whole.
type wireProvider struct{ cl *protocol.Client }

type wireLLMArgs struct {
	System    string        `json:"system,omitempty"`
	Messages  []llm.Message `json:"messages"`
	Tools     []llm.ToolDef `json:"tools,omitempty"`
	MaxTokens int           `json:"max_tokens,omitempty"`
	Think     *bool         `json:"think,omitempty"`
}

func (p wireProvider) Complete(_ context.Context, req llm.Request) (llm.Response, error) {
	args, err := json.Marshal(wireLLMArgs{
		System: req.System, Messages: req.Messages, Tools: req.Tools,
		MaxTokens: req.MaxTokens, Think: req.Think,
	})
	if err != nil {
		return llm.Response{}, err
	}
	out, err := p.cl.CallTool("llm_complete", args, false)
	if err != nil {
		return llm.Response{}, err
	}
	var resp llm.Response
	if err := json.Unmarshal([]byte(out), &resp); err != nil {
		return llm.Response{}, fmt.Errorf("llm_complete: bad response: %w", err)
	}
	return resp, nil
}
