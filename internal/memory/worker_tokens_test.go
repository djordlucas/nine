package memory

import (
	"path/filepath"
	"testing"
	"time"
)

func TestWorkerTokenLifecycle(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "reg.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close() //nolint:errcheck

	raw, err := st.WorkerTokenCreate("w1", "executor", time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if raw == "" {
		t.Fatal("empty token")
	}
	info, ok, err := st.WorkerTokenValidate(raw)
	if err != nil || !ok {
		t.Fatalf("validate: ok=%v err=%v", ok, err)
	}
	if info.AgentID != "w1" || info.Role != "executor" {
		t.Fatalf("info = %+v", info)
	}

	if _, ok, _ := st.WorkerTokenValidate("garbage"); ok {
		t.Fatal("garbage token validated")
	}

	// Expired token: mint with a negative ttl, then validate.
	old, err := st.WorkerTokenCreate("w2", "monitor", -time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := st.WorkerTokenValidate(old); ok {
		t.Fatal("expired token validated")
	}

	// Revocation by agent.
	if err := st.WorkerTokenRevokeAgent("w1"); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := st.WorkerTokenValidate(raw); ok {
		t.Fatal("revoked token still validated")
	}
}
