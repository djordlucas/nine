package mlx_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"nine/internal/llm"
	"nine/internal/llm/mlx"
)

// sseServer returns an httptest server that answers /v1/chat/completions by
// writing the given lines as SSE (the OpenAI streaming format mlx_lm.server
// speaks), and captures the raw request body it received.
func sseServer(t *testing.T, gotBody *[]byte, status int, lines ...string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			t.Errorf("unexpected path %q, want /v1/chat/completions", r.URL.Path)
		}
		b, _ := io.ReadAll(r.Body)
		*gotBody = b
		if status != 0 {
			// HTTP errors come back as a plain JSON envelope, not SSE.
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			for _, ln := range lines {
				_, _ = w.Write([]byte(ln + "\n"))
			}
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		for _, ln := range lines {
			_, _ = w.Write([]byte("data: " + ln + "\n\n"))
		}
		_, _ = w.Write([]byte("data: [DONE]\n\n"))
	}))
	t.Cleanup(srv.Close)
	return srv
}

// decodedRequest is the subset of the chat-completions request body the tests
// assert on.
type decodedRequest struct {
	Model    string `json:"model"`
	Stream   bool   `json:"stream"`
	Messages []struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	} `json:"messages"`
	Tools []struct {
		Type     string `json:"type"`
		Function struct {
			Name       string          `json:"name"`
			Parameters json.RawMessage `json:"parameters"`
		} `json:"function"`
	} `json:"tools"`
	StreamOptions *struct {
		IncludeUsage bool `json:"include_usage"`
	} `json:"stream_options"`
}

func TestCompleteStreamsTextAndUsage(t *testing.T) {
	var gotBody []byte
	srv := sseServer(t, &gotBody, 0,
		`{"choices":[{"delta":{"role":"assistant","content":"Hel"}}]}`,
		`{"choices":[{"delta":{"content":"lo"}}]}`,
		`{"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":2,"total_tokens":13}}`,
	)
	p := mlx.New("mlx-community/Qwen3.5-4B-4bit", srv.URL+"/v1", 0)

	var chunks []string
	resp, err := p.Complete(context.Background(), llm.Request{
		System:   "be terse",
		Messages: []llm.Message{{Role: "user", Text: "hi"}},
		OnChunk:  func(s string) { chunks = append(chunks, s) },
	})
	if err != nil {
		t.Fatalf("Complete: %v", err)
	}
	if resp.Text != "Hello" {
		t.Errorf("Text = %q, want %q", resp.Text, "Hello")
	}
	if strings.Join(chunks, "") != "Hello" {
		t.Errorf("OnChunk stream = %q, want %q", strings.Join(chunks, ""), "Hello")
	}
	if resp.StopReason != "end_turn" {
		t.Errorf("StopReason = %q, want end_turn", resp.StopReason)
	}
	if resp.Usage != (llm.Usage{InputTokens: 11, OutputTokens: 2}) {
		t.Errorf("Usage = %+v, want {11 2}", resp.Usage)
	}

	var req decodedRequest
	if err := json.Unmarshal(gotBody, &req); err != nil {
		t.Fatalf("decoding request: %v", err)
	}
	if req.Model != "mlx-community/Qwen3.5-4B-4bit" || !req.Stream {
		t.Errorf("model/stream = %q/%v", req.Model, req.Stream)
	}
	if req.StreamOptions == nil || !req.StreamOptions.IncludeUsage {
		t.Errorf("stream_options.include_usage not requested: %+v", req.StreamOptions)
	}
	if len(req.Messages) != 2 || req.Messages[0].Role != "system" || req.Messages[1].Content != "hi" {
		t.Errorf("messages = %+v", req.Messages)
	}
}

func TestCompleteToolCalls(t *testing.T) {
	var gotBody []byte
	srv := sseServer(t, &gotBody, 0,
		`{"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_weather","arguments":""}}]}}]}`,
		`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"city\":"}}]}}]}`,
		`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"Paris\"}"}}]}}]}`,
		`{"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":20,"completion_tokens":9,"total_tokens":29}}`,
	)
	p := mlx.New("m", srv.URL+"/v1", 0)

	resp, err := p.Complete(context.Background(), llm.Request{
		Messages: []llm.Message{{Role: "user", Text: "weather?"}},
		Tools: []llm.ToolDef{{
			Name:        "get_weather",
			Description: "Get weather",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"city":{"type":"string"}}}`),
		}},
	})
	if err != nil {
		t.Fatalf("Complete: %v", err)
	}
	if resp.StopReason != "tool_use" {
		t.Errorf("StopReason = %q, want tool_use", resp.StopReason)
	}
	if len(resp.ToolCalls) != 1 {
		t.Fatalf("ToolCalls = %+v, want one call", resp.ToolCalls)
	}
	tc := resp.ToolCalls[0]
	if tc.ID != "call_1" || tc.Name != "get_weather" {
		t.Errorf("tool call = %q %q", tc.ID, tc.Name)
	}
	var args map[string]string
	if err := json.Unmarshal(tc.Input, &args); err != nil || args["city"] != "Paris" {
		t.Errorf("arguments = %s (err %v), want city=Paris", tc.Input, err)
	}

	var req decodedRequest
	if err := json.Unmarshal(gotBody, &req); err != nil {
		t.Fatalf("decoding request: %v", err)
	}
	if len(req.Tools) != 1 || req.Tools[0].Function.Name != "get_weather" {
		t.Errorf("tools = %+v", req.Tools)
	}
}

func TestCompleteToolResultAndPriorToolCallRoundTrip(t *testing.T) {
	var gotBody []byte
	srv := sseServer(t, &gotBody, 0,
		`{"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}`,
	)
	p := mlx.New("m", srv.URL+"/v1", 0)

	_, err := p.Complete(context.Background(), llm.Request{
		Messages: []llm.Message{
			{Role: "user", Text: "weather?"},
			{Role: "assistant", Text: "", ToolCalls: []llm.ToolCall{{ID: "call_1", Name: "get_weather", Input: json.RawMessage(`{"city":"Paris"}`)}}},
			{Role: "user", ToolResults: []llm.ToolResult{{ToolCallID: "call_1", Content: "sunny"}}},
		},
	})
	if err != nil {
		t.Fatalf("Complete: %v", err)
	}

	var raw struct {
		Messages []struct {
			Role       string `json:"role"`
			Content    string `json:"content"`
			ToolCallID string `json:"tool_call_id"`
			ToolCalls  []struct {
				ID       string `json:"id"`
				Function struct {
					Name      string          `json:"name"`
					Arguments json.RawMessage `json:"arguments"`
				} `json:"function"`
			} `json:"tool_calls"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(gotBody, &raw); err != nil {
		t.Fatalf("decoding request: %v", err)
	}
	if len(raw.Messages) != 3 {
		t.Fatalf("messages = %+v", raw.Messages)
	}
	asst := raw.Messages[1]
	if len(asst.ToolCalls) != 1 || asst.ToolCalls[0].ID != "call_1" || string(asst.ToolCalls[0].Function.Arguments) != `{"city":"Paris"}` {
		t.Errorf("assistant message = %+v", asst)
	}
	tool := raw.Messages[2]
	if tool.Role != "tool" || tool.ToolCallID != "call_1" || tool.Content != "sunny" {
		t.Errorf("tool message = %+v", tool)
	}
}

func TestCompleteMaxTokensStopReason(t *testing.T) {
	var gotBody []byte
	srv := sseServer(t, &gotBody, 0,
		`{"choices":[{"delta":{"content":"partial"},"finish_reason":"length"}]}`,
	)
	p := mlx.New("m", srv.URL+"/v1", 0)
	resp, err := p.Complete(context.Background(), llm.Request{MaxTokens: 4, Messages: []llm.Message{{Role: "user", Text: "go"}}})
	if err != nil {
		t.Fatalf("Complete: %v", err)
	}
	if resp.StopReason != "max_tokens" {
		t.Errorf("StopReason = %q, want max_tokens", resp.StopReason)
	}
}

func TestCompleteHTTPError(t *testing.T) {
	var gotBody []byte
	srv := sseServer(t, &gotBody, http.StatusNotFound,
		`{"error":{"message":"model 'nope' not found","type":"invalid_request_error"}}`,
	)
	p := mlx.New("nope", srv.URL+"/v1", 0)
	_, err := p.Complete(context.Background(), llm.Request{Messages: []llm.Message{{Role: "user", Text: "hi"}}})
	if err == nil || !strings.Contains(err.Error(), "model 'nope' not found") {
		t.Errorf("err = %v, want it to surface the server's error message", err)
	}
}

func TestCompleteRateLimit(t *testing.T) {
	var gotBody []byte
	srv := sseServer(t, &gotBody, http.StatusTooManyRequests,
		`{"error":{"message":"slow down","type":"rate_limit_error"}}`,
	)
	p := mlx.New("m", srv.URL+"/v1", 0)
	_, err := p.Complete(context.Background(), llm.Request{Messages: []llm.Message{{Role: "user", Text: "hi"}}})
	var rl *llm.RateLimitError
	if !errors.As(err, &rl) || rl.Provider != "mlx" {
		t.Errorf("err = %v (%T), want *llm.RateLimitError for mlx", err, err)
	}
}
