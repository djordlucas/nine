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
