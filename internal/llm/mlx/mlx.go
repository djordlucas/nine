// Package mlx implements the llm.Provider interface against an mlx_lm.server
// instance, which serves an OpenAI-compatible chat API (default
// http://localhost:8000/v1) for models running on Apple silicon via MLX.
package mlx

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"nine/internal/llm"
)

const (
	defaultEndpoint = "http://localhost:8000/v1"

	// defaultTimeout bounds a single /v1/chat/completions call when the
	// operator sets no [llm].timeout_seconds. It matches the other local
	// adapter: generous, because a local model can take minutes on a long
	// prompt.
	defaultTimeout = 300 * time.Second
)

// Provider calls an mlx_lm.server chat endpoint.
type Provider struct {
	model    string
	endpoint string
	client   *http.Client
}

// New creates a Provider. Pass an empty endpoint to use the mlx_lm.server
// default address. timeoutSecs is the HTTP client timeout in seconds
// ([llm].timeout_seconds); 0 uses defaultTimeout and a negative value
// disables the timeout entirely, leaving cancellation to the caller's context.
func New(model, endpoint string, timeoutSecs int) *Provider {
	if endpoint == "" {
		endpoint = defaultEndpoint
	}
	timeout := defaultTimeout
	switch {
	case timeoutSecs > 0:
		timeout = time.Duration(timeoutSecs) * time.Second
	case timeoutSecs < 0:
		timeout = 0
	}
	return &Provider{
		model:    model,
		endpoint: endpoint,
		client:   &http.Client{Timeout: timeout},
	}
}

// --- OpenAI-compatible wire types (as served by mlx_lm.server) ---

type chatRequest struct {
	Model         string         `json:"model"`
	Messages      []message      `json:"messages"`
	Tools         []toolDef      `json:"tools,omitempty"`
	Stream        bool           `json:"stream"`
	MaxTokens     int            `json:"max_tokens,omitempty"`
	StreamOptions *streamOptions `json:"stream_options,omitempty"`
}

// streamOptions asks for the usage record on the final stream chunk.
type streamOptions struct {
	IncludeUsage bool `json:"include_usage"`
}

type message struct {
	Role       string     `json:"role"` // user | assistant | system | tool
	Content    string     `json:"content,omitempty"`
	ToolCalls  []toolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"` // required for tool role messages
}

type toolCall struct {
	ID       string       `json:"id"`
	Type     string       `json:"type"` // "function"
	Function functionCall `json:"function"`
}

type functionCall struct {
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments,omitempty"`
}

type toolDef struct {
	Type     string      `json:"type"` // "function"
	Function toolFuncDef `json:"function"`
}

type toolFuncDef struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters,omitempty"`
}

type streamChunk struct {
	Choices []choice `json:"choices"`
	Usage   *usage   `json:"usage,omitempty"`
}

type choice struct {
	Delta        delta  `json:"delta"`
	FinishReason string `json:"finish_reason,omitempty"`
	Index        int    `json:"index,omitempty"`
}

type delta struct {
	Role      string   `json:"role,omitempty"`
	Content   string   `json:"content,omitempty"`
	ToolCalls []tDelta `json:"tool_calls,omitempty"`
}

type tDelta struct {
	Index    int    `json:"index"`
	ID       string `json:"id,omitempty"`
	Type     string `json:"type,omitempty"`
	Function fDelta `json:"function,omitempty"`
}

type fDelta struct {
	Name      string `json:"name,omitempty"`
	Arguments string `json:"arguments,omitempty"`
}

type usage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
	TotalTokens      int `json:"total_tokens"`
}

// errorResponse is the OpenAI-style error envelope mlx_lm.server returns.
type errorResponse struct {
	Error struct {
		Message string `json:"message"`
		Type    string `json:"type"`
	} `json:"error"`
}

// Complete sends a streaming request to the server's /v1/chat/completions and
// accumulates the result. It always streams because local servers buffer
// non-streamed responses until generation finishes, which defeats OnChunk.
func (p *Provider) Complete(ctx context.Context, req llm.Request) (llm.Response, error) {
	body := chatRequest{
		Model:         p.model,
		Messages:      buildMessages(req),
		Stream:        true,
		StreamOptions: &streamOptions{IncludeUsage: true},
	}

	if req.MaxTokens > 0 {
		body.MaxTokens = req.MaxTokens
	}

	if len(req.Tools) > 0 {
		body.Tools = make([]toolDef, len(req.Tools))
		for i, t := range req.Tools {
			params := t.InputSchema
			if len(params) == 0 {
				params = json.RawMessage(`{"type":"object"}`)
			}
			body.Tools[i] = toolDef{
				Type: "function",
				Function: toolFuncDef{
					Name:        t.Name,
					Description: t.Description,
					Parameters:  params,
				},
			}
		}
	}

	data, err := json.Marshal(body)
	if err != nil {
		return llm.Response{}, err
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost,
		p.endpoint+"/chat/completions", bytes.NewReader(data))
	if err != nil {
		return llm.Response{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")

	httpResp, err := p.client.Do(httpReq)
	if err != nil {
		return llm.Response{}, err
	}
	defer httpResp.Body.Close()

	if httpResp.StatusCode != http.StatusOK {
		var errBody errorResponse
		raw, _ := io.ReadAll(httpResp.Body)
		detail := ""
		if err := json.Unmarshal(raw, &errBody); err == nil && errBody.Error.Message != "" {
			detail = errBody.Error.Message
		}
		if httpResp.StatusCode == http.StatusTooManyRequests {
			return llm.Response{}, &llm.RateLimitError{Provider: "mlx", RetryAfter: llm.RetryAfter(httpResp.Header, time.Now()), Detail: detail}
		}
		if detail != "" {
			return llm.Response{}, fmt.Errorf("mlx %d: %s", httpResp.StatusCode, detail)
		}
		return llm.Response{}, fmt.Errorf("mlx %d", httpResp.StatusCode)
	}

	var (
		content      strings.Builder
		toolCallsMap = make(map[int]*llm.ToolCall)
		doneReason   string
		usage        llm.Usage
	)

	scanner := bufio.NewScanner(httpResp.Body)
	scanner.Buffer(make([]byte, 1<<20), 1<<20)
	for scanner.Scan() {
		line := scanner.Bytes()
		// The server sends SSE: strip the "data: " prefix.
		if bytes.HasPrefix(line, []byte("data: ")) {
			line = line[6:]
		}
		if len(line) == 0 || bytes.Equal(line, []byte("[DONE]")) {
			continue
		}

		var chunk streamChunk
		if err := json.Unmarshal(line, &chunk); err != nil {
			continue
		}

		for _, c := range chunk.Choices {
			if c.Delta.Content != "" {
				content.WriteString(c.Delta.Content)
				if req.OnChunk != nil {
					req.OnChunk(c.Delta.Content)
				}
			}

			// Tool calls stream as partial deltas; accumulate them by index.
			for _, tc := range c.Delta.ToolCalls {
				idx := tc.Index
				if _, exists := toolCallsMap[idx]; !exists {
					toolCallsMap[idx] = &llm.ToolCall{
						ID:    tc.ID,
						Name:  tc.Function.Name,
						Input: []byte{},
					}
				}
				if tc.ID != "" {
					toolCallsMap[idx].ID = tc.ID
				}
				if tc.Function.Name != "" {
					toolCallsMap[idx].Name = tc.Function.Name
				}
				if tc.Function.Arguments != "" {
					toolCallsMap[idx].Input = append(toolCallsMap[idx].Input, tc.Function.Arguments...)
				}
			}

			if c.FinishReason != "" {
				doneReason = c.FinishReason
			}
		}

		if chunk.Usage != nil {
			usage = llm.Usage{
				InputTokens:  chunk.Usage.PromptTokens,
				OutputTokens: chunk.Usage.CompletionTokens,
			}
		}
	}
	if err := scanner.Err(); err != nil && err != io.EOF {
		return llm.Response{}, fmt.Errorf("read stream: %w", err)
	}

	// Convert the map to a slice, preserving order by index.
	var toolCalls []llm.ToolCall
	var maxIndex = -1
	for idx := range toolCallsMap {
		if idx > maxIndex {
			maxIndex = idx
		}
	}
	for i := 0; i <= maxIndex; i++ {
		if tc, exists := toolCallsMap[i]; exists {
			// Sanitize Input to avoid journal marshal errors from invalid JSON.
			tc.Input = llm.SanitizeRawMessage(tc.Input)
			toolCalls = append(toolCalls, *tc)
		}
	}

	return llm.Response{
		Text:       content.String(),
		ToolCalls:  toolCalls,
		StopReason: mapFinishReason(doneReason, toolCalls),
		Usage:      usage,
	}, nil
}

// buildMessages converts a llm.Request's messages to the OpenAI chat format.
// Tool results each become their own "tool" role message.
func buildMessages(req llm.Request) []message {
	var msgs []message
	if req.System != "" {
		msgs = append(msgs, message{Role: "system", Content: req.System})
	}
	for _, m := range req.Messages {
		if len(m.ToolResults) > 0 {
			for _, tr := range m.ToolResults {
				content := tr.Content
				if tr.IsError {
					content = "error: " + content
				}
				msgs = append(msgs, message{
					Role:       "tool",
					Content:    content,
					ToolCallID: tr.ToolCallID,
				})
			}
			continue
		}

		msg := message{Role: m.Role, Content: m.Text}
		if len(m.ToolCalls) > 0 {
			msg.ToolCalls = make([]toolCall, len(m.ToolCalls))
			for i, tc := range m.ToolCalls {
				// Sanitize Input: nil/invalid → {} so arguments is always
				// present and valid JSON for the API.
				args := llm.SanitizeRawMessage(tc.Input)
				if args == nil {
					args = json.RawMessage(`{}`)
				}
				msg.ToolCalls[i] = toolCall{
					ID:   tc.ID,
					Type: "function",
					Function: functionCall{
						Name:      tc.Name,
						Arguments: args,
					},
				}
			}
		}
		msgs = append(msgs, msg)
	}
	return msgs
}

// mapFinishReason converts OpenAI finish reasons to Nine's stop reasons.
func mapFinishReason(reason string, calls []llm.ToolCall) string {
	if len(calls) > 0 {
		return "tool_use"
	}
	switch reason {
	case "stop":
		return "end_turn"
	case "length":
		return "max_tokens"
	case "tool_calls":
		return "tool_use"
	default:
		return "end_turn"
	}
}
