package runtime

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"

	"nine/internal/agent"
	"strings"
	"time"

	"nine/internal/embed"
	"nine/internal/memory"
	"nine/internal/protocol"
)

// A registered worker's tool calls must dispatch through its per-child
// role-scoped dispatcher, not the operator core dispatcher
// (adr/agent-processes.md, review finding 2).
func TestWorkerToolCallUsesPerChildDispatcher(t *testing.T) {
	d := newTestDaemon(t)
	child := agent.New()
	child.InjectHandler("memory_get", func(_ context.Context, _ json.RawMessage) (string, error) {
		return "child-store-value", nil
	})
	var gotRole, gotParent string
	d.SetWorkerDispatcherFn(func(agentID, role, parentID string) *agent.Dispatcher {
		gotRole, gotParent = role, parentID
		return child
	})

	cl, err := protocol.Connect(d.SocketPath())
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close() //nolint:errcheck
	if err := cl.RegisterAgentWorker("w9", "executor", "parent-7", 4242); err != nil {
		t.Fatal(err)
	}
	if gotRole != "executor" || gotParent != "parent-7" {
		t.Fatalf("dispatcher fn got role=%q parent=%q", gotRole, gotParent)
	}

	out, err := cl.CallTool("memory_get", json.RawMessage(`{}`), false)
	if err != nil {
		t.Fatal(err)
	}
	if out != "child-store-value" {
		t.Fatalf("tool_call output = %q, want the per-child dispatcher's value", out)
	}

	// llm_complete is still allowed on a worker connection and stays on core:
	// with no core dispatcher wired it falls through to "unknown tool", not to
	// the child dispatcher and not to a refusal.
	if _, err := cl.CallTool(llmCompleteToolName, json.RawMessage(`{"messages":[]}`), false); err == nil {
		t.Fatal("llm_complete unexpectedly succeeded with no queue/core wired")
	}
}

// An ordinary (unregistered) connection must not reach the per-child
// dispatcher.
func TestNonWorkerConnIgnoresChildDispatcher(t *testing.T) {
	d := newTestDaemon(t)
	child := agent.New()
	child.InjectHandler("memory_get", func(_ context.Context, _ json.RawMessage) (string, error) {
		return "child-store-value", nil
	})
	d.SetWorkerDispatcherFn(func(agentID, role, parentID string) *agent.Dispatcher { return child })

	cl, err := protocol.Connect(d.SocketPath())
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close() //nolint:errcheck
	// No register: the call must not hit the child dispatcher. With no core
	// dispatcher and no plugins wired, the daemon answers "unknown tool".
	if _, err := cl.CallTool("memory_get", json.RawMessage(`{}`), false); err == nil {
		t.Fatal("unregistered connection reached a tool")
	}

	// llm_complete on an unregistered connection is refused outright.
	if _, err := cl.CallTool(llmCompleteToolName, json.RawMessage(`{}`), false); err == nil {
		t.Fatal("llm_complete allowed without worker registration")
	}
}

// The builder's WorkerDispatcher prunes to the role allowlist and keeps core
// tools bound to the child's agent id.
func TestWorkerDispatcherRoleScope(t *testing.T) {
	b := &AgentBuilder{cfg: AgentBuilderConfig{Loop: LoopConfig{SystemPrompt: "sys"}}}
	b.roles = NewRoleRegistry(nil, "executor")
	d := b.WorkerDispatcher("w1", "monitor", "parent-1")
	if d == nil {
		t.Fatal("nil dispatcher")
	}
	if !d.Has("memory_get") {
		t.Fatal("core memory_get missing from worker dispatcher")
	}
	// monitor is a read-only leaf role: shell-ish tools must be pruned.
	if d.Has("run_agent") {
		t.Fatal("run_agent present in a monitor-scoped worker dispatcher")
	}
}

// The boot sweep reaps a crashed daemon's orphan agent-workers: a live pid in
// a pidfile is killed and the file removed; a dead pid just loses its file.
func TestSweepWorkerPids(t *testing.T) {
	dir := t.TempDir()
	sock := filepath.Join(dir, "d.sock")
	d := New(sock, nil, nil)

	// A live orphan: a sleep process standing in for a stranded worker.
	sleep := exec.Command("sleep", "60")
	if err := sleep.Start(); err != nil {
		t.Fatal(err)
	}
	writeWorkerPid(sock, "orphan-1", sleep.Process.Pid)
	// A dead pid.
	writeWorkerPid(sock, "dead-1", 1<<22)

	d.sweepWorkerPids()

	if err := sleep.Process.Signal(syscall.Signal(0)); err == nil {
		sleep.Process.Kill() //nolint:errcheck
		t.Fatal("orphan pid still alive after sweep")
	}
	for _, name := range []string{"orphan-1.pid", "dead-1.pid"} {
		if _, err := os.Stat(filepath.Join(workerPidDir(sock), name)); !os.IsNotExist(err) {
			t.Fatalf("%s still present after sweep", name)
		}
	}
}

// A board task claimed by an orphaned (dead) agent-worker is requeued at boot;
// one claimed by anyone else stays running.
func TestRequeueOrphanClaims(t *testing.T) {
	store, err := memory.Open(filepath.Join(t.TempDir(), "reg.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck

	dead, err := store.BoardTaskCreate("dead worker's task", "", "parent", "detached", "", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.BoardTaskClaim(dead.ID, "w-dead"); err != nil {
		t.Fatal(err)
	}
	alive, err := store.BoardTaskCreate("live worker's task", "", "parent", "detached", "", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.BoardTaskClaim(alive.ID, "w-alive"); err != nil {
		t.Fatal(err)
	}

	d := &Daemon{registry: store}
	d.requeueOrphanClaims([]string{"w-dead"})

	got, ok, err := store.BoardTaskGet(dead.ID)
	if err != nil || !ok {
		t.Fatalf("get dead task: %v %v", ok, err)
	}
	if got.Status != memory.BoardQueued || got.ClaimedBy != "" {
		t.Fatalf("dead task = status %q claimed_by %q, want queued/\"\"", got.Status, got.ClaimedBy)
	}
	got, ok, err = store.BoardTaskGet(alive.ID)
	if err != nil || !ok {
		t.Fatalf("get alive task: %v %v", ok, err)
	}
	if got.Status != memory.BoardRunning || got.ClaimedBy != "w-alive" {
		t.Fatalf("alive task = status %q claimed_by %q, want running/w-alive", got.Status, got.ClaimedBy)
	}
}

// Mint/validate over the wire, and revocation when the worker's connection
// closes (adr/agent-processes.md Q5, §5).
func TestWorkerTokenMintValidateRevoke(t *testing.T) {
	store, err := memory.Open(filepath.Join(t.TempDir(), "reg.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck
	d := newTestDaemon(t)
	d.registry = store

	cl, err := protocol.Connect(d.SocketPath())
	if err != nil {
		t.Fatal(err)
	}
	raw, err := cl.MintWorkerToken("w1", "executor", 60)
	if err != nil {
		t.Fatal(err)
	}
	if raw == "" {
		t.Fatal("empty token")
	}
	scope, err := cl.ValidateWorkerToken(raw)
	if err != nil {
		t.Fatalf("validate minted token: %v", err)
	}
	if !strings.Contains(scope, `"agent_id":"w1"`) || !strings.Contains(scope, `"role":"executor"`) {
		t.Fatalf("scope = %s", scope)
	}
	if _, err := cl.ValidateWorkerToken("garbage"); err == nil {
		t.Fatal("garbage token validated")
	}
	cl.Close() //nolint:errcheck

	// The worker never registered, so no per-agent revocation ran; revoke
	// explicitly here to model conn-close revocation, then re-validate.
	if err := store.WorkerTokenRevokeAgent("w1"); err != nil {
		t.Fatal(err)
	}
	if _, err := cl2Validate(t, d, raw); err == nil {
		t.Fatal("revoked token validated")
	}
}

func cl2Validate(t *testing.T, d *Daemon, raw string) (string, error) {
	t.Helper()
	cl, err := protocol.Connect(d.SocketPath())
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close() //nolint:errcheck
	return cl.ValidateWorkerToken(raw)
}

// A registered worker's tokens are revoked when its connection closes.
func TestWorkerTokenRevokedOnConnClose(t *testing.T) {
	store, err := memory.Open(filepath.Join(t.TempDir(), "reg.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck
	d := newTestDaemon(t)
	d.registry = store

	cl, err := protocol.Connect(d.SocketPath())
	if err != nil {
		t.Fatal(err)
	}
	raw, err := cl.MintWorkerToken("w2", "executor", 60)
	if err != nil {
		t.Fatal(err)
	}
	if err := cl.RegisterAgentWorker("w2", "executor", "", 1); err != nil {
		t.Fatal(err)
	}
	cl.Close() //nolint:errcheck
	for range 100 {
		if _, ok, _ := store.WorkerTokenValidate(raw); !ok {
			return // revoked
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("token not revoked after worker conn closed")
}

// A worker_ask from a registered child resolves through HITL and the answer
// comes back on the same connection as worker_answer
// (adr/agent-processes.md P2).
func TestWorkerAskAnswer(t *testing.T) {
	store, err := memory.Open(filepath.Join(t.TempDir(), "reg.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck
	d := newTestDaemon(t)
	d.registry = store
	d.store = store
	d.hitl = NewHITL(store, time.Minute)

	cl, err := protocol.Connect(d.SocketPath())
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close() //nolint:errcheck
	if err := cl.RegisterAgentWorker("w3", "executor", "parent-9", 1); err != nil {
		t.Fatal(err)
	}

	answerCh := make(chan string, 1)
	go func() {
		ans, err := cl.AskWorker("proceed?", []string{"yes", "no"}, "parent-9")
		if err != nil {
			answerCh <- "ERR:" + err.Error()
			return
		}
		answerCh <- ans
	}()

	// Wait for the pending request on a second connection (the first is blocked
	// in AskWorker's read), then answer it as the parent session would.
	cl2, err := protocol.Connect(d.SocketPath())
	if err != nil {
		t.Fatal(err)
	}
	defer cl2.Close() //nolint:errcheck
	var reqs []protocol.PendingQuestion
	for range 100 {
		reqs, err = cl2.ListHumanRequests()
		if err == nil && len(reqs) > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if len(reqs) == 0 {
		t.Fatal("no pending human request from worker_ask")
	}
	if reqs[0].AgentID != "w3" {
		t.Fatalf("pending request owner = %q, want w3 (the asker)", reqs[0].AgentID)
	}
	// AskFrom persists the row just before arming the pending map, so the list
	// can see the row a beat early — retry the answer until it lands.
	deadline := time.Now().Add(5 * time.Second)
	for {
		err := cl2.AnswerHuman("parent-9", reqs[0].ID, "yes")
		if err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("answer never landed: %v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	select {
	case ans := <-answerCh:
		if ans != "yes" {
			t.Fatalf("answer = %q, want yes", ans)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no worker_answer within 5s")
	}
}

// index_turn from a registered worker runs the daemon-side indexer: the turn's
// embedding lands in the registry's vector store (adr/agent-processes.md P4).
func TestIndexTurnFromWorker(t *testing.T) {
	store, err := memory.Open(filepath.Join(t.TempDir(), "reg.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck
	d := newTestDaemon(t)
	d.registry = store
	d.embedder = embed.EmbedderFunc(func(_ context.Context, text string) ([]float32, error) {
		return []float32{float32(len(text)), 1, 0}, nil
	})

	cl, err := protocol.Connect(d.SocketPath())
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close() //nolint:errcheck
	if err := cl.RegisterAgentWorker("indexer", "", "", 1); err != nil {
		t.Fatal(err)
	}
	if err := cl.IndexTurn("a1", json.RawMessage(`{"seq":3,"result":"hello world"}`)); err != nil {
		t.Fatal(err)
	}
	vecs, err := store.VectorQuery("session-index", []float32{11, 1, 0}, 5)
	if err != nil {
		t.Fatal(err)
	}
	if len(vecs) != 1 || vecs[0].Key != "a1" {
		t.Fatalf("vectors = %+v, want one vector keyed a1", vecs)
	}

	// Unregistered connection: refused.
	cl2, err := protocol.Connect(d.SocketPath())
	if err != nil {
		t.Fatal(err)
	}
	defer cl2.Close() //nolint:errcheck
	if err := cl2.IndexTurn("a1", json.RawMessage(`{"seq":4,"result":"x"}`)); err == nil {
		t.Fatal("index_turn allowed without worker registration or token")
	}
}
