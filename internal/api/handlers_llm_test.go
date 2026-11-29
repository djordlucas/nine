package api

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"nine/internal/api/apigen"
	"nine/internal/config"
	"nine/internal/protocol"
)

// fakeLLMDaemon answers worker_token_validate (token "wtok" is live) and
// tool_call llm_complete, recording the token the call carried.
func fakeLLMDaemon(t *testing.T, gotToken chan string) string {
	t.Helper()
	sock := filepath.Join(t.TempDir(), "d.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() }) //nolint:errcheck
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close() //nolint:errcheck
				sc := bufio.NewScanner(c)
				sc.Buffer(make([]byte, 1024*1024), 1024*1024)
				enc := json.NewEncoder(c)
				for sc.Scan() {
					var m protocol.Msg
					if json.Unmarshal(sc.Bytes(), &m) != nil {
						continue
					}
					switch m.Type {
					case protocol.TypeWorkerTokenValidate:
						if m.Text == "wtok" {
							enc.Encode(protocol.NewTextMsg(protocol.TypeWorkerTokenValidate, `{"agent_id":"w1","role":"executor"}`)) //nolint:errcheck
						} else {
							enc.Encode(protocol.NewErrorMsg("invalid or expired worker token")) //nolint:errcheck
						}
					case protocol.TypeToolCall:
						gotToken <- m.Token
						enc.Encode(protocol.NewTextMsg(protocol.TypeToolCall, `{"text":"pong","stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":2}}`)) //nolint:errcheck
					}
				}
			}(conn)
		}
	}()
	return sock
}

func newLLMTestServer(t *testing.T, sock string) *Server {
	t.Helper()
	return NewServer(Config{
		APIConfig:  config.APIConfig{AuthToken: "operator-token"},
		SocketPath: sock,
		Version:    "test",
		StartTime:  time.Now(),
	})
}

func TestLlmCompleteRESTAlias(t *testing.T) {
	gotToken := make(chan string, 1)
	s := newLLMTestServer(t, fakeLLMDaemon(t, gotToken))

	ctx := context.WithValue(context.Background(), bearerTokenKey{}, "wtok")
	body := apigen.LLMCompleteRequest{
		System:   ptr("sys"),
		Messages: []apigen.LLMMessage{{Role: apigen.LLMMessageRoleUser, Text: ptr("hi")}},
	}
	resp, err := s.LlmComplete(ctx, apigen.LlmCompleteRequestObject{Body: &body})
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	if err := resp.VisitLlmCompleteResponse(w); err != nil {
		t.Fatal(err)
	}
	if w.Code != 200 {
		t.Fatalf("status = %d body %s", w.Code, w.Body.String())
	}
	var out apigen.LLMCompleteResponse
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.Text == nil || *out.Text != "pong" {
		t.Fatalf("text = %v", out.Text)
	}
	if tok := <-gotToken; tok != "wtok" {
		t.Fatalf("daemon received token %q, want wtok", tok)
	}
}

func TestValidBearerAcceptsWorkerToken(t *testing.T) {
	gotToken := make(chan string, 1)
	s := newLLMTestServer(t, fakeLLMDaemon(t, gotToken))

	req := httptest.NewRequest("GET", "/api/v1/status", nil)
	req.Header.Set("Authorization", "Bearer wtok")
	if !s.validBearer(req) {
		t.Fatal("live worker token rejected")
	}
	req2 := httptest.NewRequest("GET", "/api/v1/status", nil)
	req2.Header.Set("Authorization", "Bearer nope")
	if s.validBearer(req2) {
		t.Fatal("bad token accepted")
	}
	req3 := httptest.NewRequest("GET", "/api/v1/status", nil)
	req3.Header.Set("Authorization", "Bearer operator-token")
	if !s.validBearer(req3) {
		t.Fatal("operator token rejected")
	}
}

