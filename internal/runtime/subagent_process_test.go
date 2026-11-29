package runtime

import (
	"context"
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"nine/internal/protocol"
)

// TestMain doubles as the agent-worker child when NINE_TEST_AGENT_WORKER=1:
// the test binary re-exec'd by runSubAgentProcess connects to the daemon
// socket, registers, takes the task, and delivers a canned result — the same
// wire flow cmd/nine's agent-worker runs (covered there end-to-end).
func TestMain(m *testing.M) {
	if os.Getenv("NINE_TEST_AGENT_WORKER") == "1" {
		fakeAgentWorkerChild()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func fakeAgentWorkerChild() {
	fs := flag.NewFlagSet("agent-worker", flag.ExitOnError)
	socket := fs.String("socket", "", "")
	agentID := fs.String("agent-id", "", "")
	_ = fs.String("role", "executor", "")
	parent := fs.String("parent", "", "")
	_ = fs.Parse(os.Args[2:]) // os.Args[1] is "agent-worker"
	cl, err := protocol.Connect(*socket)
	if err != nil {
		os.Exit(1)
	}
	if err := cl.RegisterAgentWorker(*agentID, "executor", *parent, os.Getpid()); err != nil {
		os.Exit(1)
	}
	task, err := cl.Recv()
	if err != nil || task.Type != protocol.TypeWorkerTask {
		os.Exit(1)
	}
	if err := cl.SendWorkerResult(task.ID, "child says hi", "done"); err != nil {
		os.Exit(1)
	}
}

func newTestDaemon(t *testing.T) *Daemon {
	t.Helper()
	sock := filepath.Join(t.TempDir(), "d.sock")
	d := New(sock, nil, nil)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go d.Start(ctx) //nolint:errcheck
	for range 100 {
		if protocol.CanConnect(sock) {
			return d
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("daemon did not start listening")
	return nil
}

func TestRunSubAgentProcessEndToEnd(t *testing.T) {
	t.Setenv("NINE_TEST_AGENT_WORKER", "1")
	d := newTestDaemon(t)
	b := &AgentBuilder{cfg: AgentBuilderConfig{Loop: LoopConfig{SystemPrompt: "sys"}}}
	b.SetWorkerSpawner(d)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	b.SetWorkerBin(exe)

	res, ok := b.runSubAgentProcess(context.Background(), "parent-1", "do it", "sub-1", "task-1", Role{Name: "executor"}, "the prompt")
	if !ok {
		t.Fatal("process path not taken")
	}
	if res.Err != nil {
		t.Fatalf("runSubAgentProcess err: %v", res.Err)
	}
	if res.Result != "child says hi" {
		t.Fatalf("result = %q, want %q", res.Result, "child says hi")
	}
	d.workerMu.Lock()
	pid := d.workerPids["sub-1"]
	d.workerMu.Unlock()
	if pid == 0 {
		t.Fatal("daemon pid registry has no entry for the child")
	}
}

func TestRunSubAgentProcessChildCrash(t *testing.T) {
	d := newTestDaemon(t)
	b := &AgentBuilder{cfg: AgentBuilderConfig{}}
	b.SetWorkerSpawner(d)
	b.SetWorkerBin("/bin/true") // exits 0 immediately, never registers

	res, ok := b.runSubAgentProcess(context.Background(), "parent-1", "do it", "sub-2", "", Role{Name: "executor"}, "p")
	if !ok {
		t.Fatal("process path not taken")
	}
	if res.Err == nil || !strings.Contains(res.Err.Error(), "exited during startup") {
		t.Fatalf("err = %v, want startup-exit error", res.Err)
	}
}

func TestRunSubAgentProcessNoSpawner(t *testing.T) {
	b := &AgentBuilder{cfg: AgentBuilderConfig{SpawnAgentsAsProcess: true}}
	if _, ok := b.runSubAgentProcess(context.Background(), "parent-1", "t", "s", "", Role{Name: "executor"}, "p"); ok {
		t.Fatal("process path taken without a spawner wired")
	}
}

