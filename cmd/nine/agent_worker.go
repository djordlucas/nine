package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"

	"nine/internal/agent"
	ninectx "nine/internal/context"
	"nine/internal/llm"
	"nine/internal/protocol"
)

// `nine agent-worker` is the child half of adr/agent-processes.md: one spawned
// sub-agent loop as an OS process. It is dispatched before the logger and
// config load in main, like `nine mcp serve` — it is spawned by the daemon,
// never run directly. It registers on the daemon socket, takes one
// worker_task, and runs it with every tool call and the LLM call forwarded
// over the socket; the daemon stays the single owner of the store, the queue
// and the enforcement points.

// agentWorkerArgs reports whether argv invokes `nine agent-worker`.
func agentWorkerArgs(args []string) bool {
	return len(args) >= 1 && args[0] == "agent-worker"
}

// agentWorkerAndExit runs one agent-worker child and never returns.
func agentWorkerAndExit() {
	fs := flag.NewFlagSet("agent-worker", flag.ExitOnError)
	socket := fs.String("socket", "", "daemon unix socket path (required)")
	agentID := fs.String("agent-id", "", "agent id this worker runs as (required)")
	role := fs.String("role", "executor", "resolved leaf role")
	parent := fs.String("parent", "", "spawning session's agent id (owns approval gates)")
	_ = fs.Parse(os.Args[2:])
	if *socket == "" || *agentID == "" {
		fmt.Fprintln(os.Stderr, "nine agent-worker: --socket and --agent-id are required — this subcommand is spawned by the daemon, not run directly")
		os.Exit(2)
	}
	if err := applyWorkerRlimits(); err != nil {
		fmt.Fprintln(os.Stderr, "agent-worker: rlimit:", err)
		os.Exit(1)
	}
	if err := runAgentWorker(*socket, *agentID, *role, *parent); err != nil {
		fmt.Fprintln(os.Stderr, "agent-worker:", err)
		os.Exit(1)
	}
}

// applyWorkerRlimits applies the daemon-passed resource caps. The daemon sets
// NINE_AGENT_WORKER_MAX_AS_MB from [agents].max_memory_mb; the child applies it
// itself so the cap holds even if the spawner's env handling changes
// (adr/agent-processes.md, Limits). 0/unset means no cap.
func applyWorkerRlimits() error {
	raw := os.Getenv("NINE_AGENT_WORKER_MAX_AS_MB")
	if raw == "" {
		return nil
	}
	mb, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || mb <= 0 {
		return nil
	}
	limit := syscall.Rlimit{Cur: uint64(mb) * 1024 * 1024, Max: uint64(mb) * 1024 * 1024}
	// An unprivileged process cannot raise the hard limit: clamp the cap to
	// what the daemon inherited instead of failing startup.
	var cur syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_AS, &cur); err == nil {
		if limit.Max > cur.Max {
			limit.Max = cur.Max
		}
		if limit.Cur > limit.Max {
			limit.Cur = limit.Max
		}
	}
	if err := syscall.Setrlimit(syscall.RLIMIT_AS, &limit); err != nil {
		return fmt.Errorf("RLIMIT_AS %d MB: %w", mb, err)
	}
	return nil
}

func runAgentWorker(socket, agentID, role, parentID string) error {
	cl, err := protocol.Connect(socket)
	if err != nil {
		return fmt.Errorf("connect: %w", err)
	}
	defer cl.Close() //nolint:errcheck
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
	// socket; the daemon's dispatcher (role-scoped, gated, store-bound) runs
	// the real one. The child implements no tool itself.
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
	// Process children get ask_human mapped onto the worker_ask wire verb: the
	// question is owned by the parent session, which is where a human answers
	// it (adr/agent-processes.md P2). The daemon never sees this tool call —
	// the child intercepts it here.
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
			fmt.Fprintln(os.Stderr, "agent-worker: send event:", err)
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
// llm_complete tool, so the child's calls enter the daemon's single llm.Queue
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
