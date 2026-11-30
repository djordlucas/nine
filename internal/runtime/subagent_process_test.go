package runtime

import (
	"context"
	"flag"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"nine/internal/agent"
	ninectx "nine/internal/context"
	"nine/internal/llm"
	"nine/internal/memory"
	"nine/internal/plugin"
	"nine/internal/protocol"
)

// TestMain doubles as the agent-worker child when NINE_TEST_AGENT_WORKER=1:
// the test binary re-exec'd by runSubAgentProcess connects to the daemon
// socket, registers, takes the task, and delivers a canned result — the same
// wire flow cmd/nine's agent-worker runs (covered there end-to-end).
func TestMain(m *testing.M) {
	switch os.Getenv("NINE_TEST_AGENT_WORKER") {
	case "1":
		fakeAgentWorkerChild()
		os.Exit(0)
	case "sleep":
		// A long-lived process whose argv still says "agent-worker" — used by
		// the boot-sweep test as a live orphan that the pid-identity check
		// must recognize and reap.
		select {}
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
	// The pidfile existed during the run and was removed when it finished.
	if _, err := os.Stat(filepath.Join(workerPidDir(d.SocketPath()), "sub-1.pid")); !os.IsNotExist(err) {
		t.Fatal("pidfile still present after the run finished")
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


// buildNineTestBinary compiles the real nine binary once per test run, so the
// eval can spawn a genuine `nine agent-worker` child (Q2 harness,
// adr/agent-processes.md §7).
func buildNineTestBinary(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "nine")
	cmd := exec.Command("go", "build", "-o", bin, "../../cmd/nine")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("build nine: %v\n%s", err, out)
	}
	return bin
}

// TestRunAgentProcessFullStack is the Q2 harness: a real `nine agent-worker`
// child process runs one run_agent turn against a live daemon — register,
// worker_task, llm_complete through the daemon's queue, worker_result — and
// the elapsed time is compared with the in-process goroutine path.
func TestRunAgentProcessFullStack(t *testing.T) {
	if testing.Short() {
		t.Skip("full-stack eval; skip in -short")
	}
	store, err := memory.Open(filepath.Join(t.TempDir(), "reg.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close() //nolint:errcheck
	d := newTestDaemon(t)
	d.registry = store

	provider := llm.ProviderFunc(func(_ context.Context, _ llm.Request) (llm.Response, error) {
		return llm.Response{Text: "pong", StopReason: "end_turn"}, nil
	})
	b := NewAgentBuilder(AgentBuilderConfig{
		Loop:                 LoopConfig{Mgr: plugin.NewManager(""), SystemPrompt: "sys", ContextBudget: 100_000},
		InitialQueue:         llm.NewQueue(provider, 1),
		SpawnAgentsAsProcess: true,
	})
	b.roles = NewRoleRegistry(nil, "executor")
	b.SetWorkerSpawner(d)
	d.SetWorkerDispatcherFn(b.WorkerDispatcher)
	d.ConfigureCoreTools(b.CoreDispatcher())
	b.SetWorkerBin(buildNineTestBinary(t))

	start := time.Now()
	res, ok := b.runSubAgentProcess(context.Background(), "parent-1", "say hi", "sub-1", "task-1", Role{Name: "executor", AllTools: true}, "say hi")
	procElapsed := time.Since(start)
	if !ok {
		t.Fatal("process path not taken")
	}
	if res.Err != nil {
		t.Fatalf("process run: %v", res.Err)
	}
	if res.Result != "pong" {
		t.Fatalf("process result = %q, want pong", res.Result)
	}

	// In-process path for comparison, same fake provider.
	start = time.Now()
	got, err := RunSubAgentSync(context.Background(), "sub-2", "say hi", agent.NewLoop(agent.Config{
		SystemCore: "sys", Priority: llm.PriorityBackground,
	}, ninectx.New(ninectx.Config{Budget: 100_000}), llm.NewQueue(provider, 1), agent.New()), nil, nil)
	goroutineElapsed := time.Since(start)
	if err != nil || got != "pong" {
		t.Fatalf("goroutine run: got %q err %v", got, err)
	}
	t.Logf("Q2 harness: process path %v (spawn+register+task+llm_complete+result), goroutine path %v", procElapsed, goroutineElapsed)
}
