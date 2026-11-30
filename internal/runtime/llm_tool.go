package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"nine/internal/agent"
	"nine/internal/llm"
	"nine/internal/protocol"
)

// llmCompleteArgs is the wire shape of the llm_complete tool's input: an
// llm.Request without its callback fields, which cannot cross a process
// boundary (adr/agent-processes.md §3, Q1).
type llmCompleteArgs struct {
	System    string        `json:"system,omitempty"`
	Messages  []llm.Message `json:"messages"`
	Tools     []llm.ToolDef `json:"tools,omitempty"`
	MaxTokens int           `json:"max_tokens,omitempty"`
	Think     *bool         `json:"think,omitempty"`
}

// llmCompleteToolName is the one daemon-side LLM entry point for agent-worker
// child processes. The daemon refuses it on connections that have not
// registered as a worker (see handlePluginCall/handleToolCall).
const llmCompleteToolName = "llm_complete"

// llmChunkJournal is carried in the context of an llm_complete dispatch: the
// daemon's handleToolCall sets it for registered worker connections so streamed
// chunks are journaled under the calling worker's agent id (adr/agent-processes.md
// §3: chunks come back as journal events).
type llmChunkJournal func(msg protocol.Msg)

type llmChunkJournalKey struct{}

// registerLLMCompleteTool wires llm_complete onto d: the request enters the
// daemon's single llm.Queue, so the concurrency cap, rate-limit backoff and
// usage recording stay single-owner, and provider credentials never leave the
// daemon. It is injected on the core dispatcher only — never into
// InterceptedDefs — so agent loops never see it as a model-callable tool.
func registerLLMCompleteTool(d *agent.Dispatcher, queue func() *llm.Queue) {
	d.InjectHandler(llmCompleteToolName, func(ctx context.Context, args json.RawMessage) (string, error) {
		q := queue()
		if q == nil {
			return "", errors.New("llm_complete: no LLM queue configured")
		}
		var a llmCompleteArgs
		if err := json.Unmarshal(args, &a); err != nil {
			return "", fmt.Errorf("llm_complete: %w", err)
		}
		if len(a.Messages) == 0 {
			return "", errors.New("llm_complete: messages is required")
		}
		req := llm.Request{
			System: a.System, Messages: a.Messages, Tools: a.Tools,
			MaxTokens: a.MaxTokens, Think: a.Think,
		}
		// Streamed chunks cannot ride the request/response reply; journal them
		// as events under the calling worker's agent id when the daemon set a
		// journaller in the context (worker connections).
		if j, _ := ctx.Value(llmChunkJournalKey{}).(llmChunkJournal); j != nil {
			agentID, _ := ctx.Value(workerAgentIDKey{}).(string)
			req.OnChunk = func(chunk string) { j(protocol.NewResponseChunkMsg(agentID, chunk)) }
			req.OnThinkingChunk = func(chunk string) { j(protocol.NewThinkingChunkMsg(agentID, chunk)) }
		}
		resp, err := q.Submit(ctx, 0, req)
		if err != nil {
			return "", err
		}
		out, err := json.Marshal(resp)
		if err != nil {
			return "", err
		}
		return string(out), nil
	})
}

// workerAgentIDKey carries the registered worker's agent id through a tool_call
// dispatch (set by handleToolCall).
type workerAgentIDKey struct{}
