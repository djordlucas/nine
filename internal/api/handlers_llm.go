package api

import (
	"context"
	"encoding/json"

	"nine/internal/api/apigen"
	"nine/internal/llm"
)

// LlmComplete is the REST alias for the llm_complete tool
// (adr/agent-processes.md P2): for non-MCP external agents. The request enters
// the daemon's single LLM queue via a token-authenticated tool_call — the
// caller's bearer token (operator or scoped worker token) is forwarded so the
// daemon can authorize the call on a non-worker connection.
func (s *Server) LlmComplete(ctx context.Context, request apigen.LlmCompleteRequestObject) (apigen.LlmCompleteResponseObject, error) {
	if request.Body == nil {
		return apigen.LlmComplete400JSONResponse(errorBody("bad_request", "missing body", nil)), nil
	}
	cl, err := s.getDaemonClient()
	if err != nil {
		return apigen.LlmComplete503JSONResponse(errorBody("service_unavailable", err.Error(), nil)), nil
	}
	defer cl.Close() //nolint:errcheck

	args, err := json.Marshal(request.Body)
	if err != nil {
		return apigen.LlmComplete400JSONResponse(errorBody("bad_request", err.Error(), nil)), nil
	}
	out, err := cl.CallToolWithToken("llm_complete", args, bearerTokenFrom(ctx))
	if err != nil {
		return apigen.LlmComplete500JSONResponse(errorBody("internal_error", err.Error(), nil)), nil
	}
	var resp llm.Response
	if err := json.Unmarshal([]byte(out), &resp); err != nil {
		return apigen.LlmComplete500JSONResponse(errorBody("internal_error", "bad llm_complete response: "+err.Error(), nil)), nil
	}

	apiResp := apigen.LLMCompleteResponse{
		Text:         ptr(resp.Text),
		StopReason:   ptr(apigen.LLMCompleteResponseStopReason(resp.StopReason)),
		ThinkingUsed: ptr(resp.ThinkingUsed),
		Usage: &apigen.LLMUsage{
			InputTokens:  ptr(resp.Usage.InputTokens),
			OutputTokens: ptr(resp.Usage.OutputTokens),
		},
	}
	if len(resp.ToolCalls) > 0 {
		calls := make([]apigen.LLMToolCall, 0, len(resp.ToolCalls))
		for _, tc := range resp.ToolCalls {
			calls = append(calls, apigen.LLMToolCall{Id: tc.ID, Name: tc.Name})
		}
		apiResp.ToolCalls = &calls
	}
	return apigen.LlmComplete200JSONResponse(apiResp), nil
}

