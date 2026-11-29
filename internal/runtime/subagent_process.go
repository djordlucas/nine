package runtime

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"time"

	"nine/internal/agent"
	"nine/internal/proc"
)

// The process spawn path for sub-agents (adr/agent-processes.md §3, §7 P1):
// run() execs `nine agent-worker` as a child OS process, waits for it to
// register on the daemon socket, delivers the run as a worker_task, and waits
// for the worker_result. Turn cancellation SIGTERMs the child (SIGKILL after
// proc.StopGrace); a child crash fails the run without touching the daemon.

// workerSpawnStartupTimeout bounds how long the spawner waits for the child to
// register before failing the run.
const workerSpawnStartupTimeout = 10 * time.Second

// SetWorkerSpawner wires the daemon's worker-spawner surface into the builder
// (called from assembly, where both exist).
func (f *AgentBuilder) SetWorkerSpawner(sp WorkerSpawner) {
	f.workerSpawner.Store(&sp)
}

// SetWorkerBin overrides the binary exec'd for agent-worker children (tests).
func (f *AgentBuilder) SetWorkerBin(path string) { f.workerBin = path }

// runSubAgentProcess runs one sub-agent as a child process and returns its
// result. Falls back to an error the caller maps to the in-process path when no
// spawner is wired.
func (f *AgentBuilder) runSubAgentProcess(ctx context.Context, task, subID, taskID string, leaf Role, prompt string) (agent.SubAgentResult, bool) {
	spPtr := f.workerSpawner.Load()
	if spPtr == nil {
		return agent.SubAgentResult{}, false
	}
	sp := *spPtr
	exe := f.workerBin
	if exe == "" {
		var err error
		exe, err = os.Executable()
		if err != nil {
			return agent.SubAgentResult{Task: task, Err: err}, true
		}
	}
	cmd := exec.Command(exe, "agent-worker", "--socket", sp.SocketPath(), "--agent-id", subID, "--role", leaf.Name) //nolint:gosec // exe is this binary
	// The child's stdout/stderr go to the daemon's own log destination, not a
	// terminal; the daemon owns its children's output like its own (same as
	// EnsureDaemon for the daemon itself).
	if err := cmd.Start(); err != nil {
		return agent.SubAgentResult{Task: task, Err: fmt.Errorf("spawn agent-worker: %w", err)}, true
	}
	watch := proc.WatchProcess(cmd)
	crashCh := make(chan error, 1)
	go func() { crashCh <- watch.Wait() }()
	stop := func() {
		if watch.Exited() {
			return
		}
		_ = cmd.Process.Signal(syscall.SIGTERM)
		select {
		case <-watch.Done():
		case <-time.After(proc.StopGrace):
			_ = cmd.Process.Kill()
			<-watch.Done()
		}
	}
	defer stop()

	// Wait for the child to register on the daemon socket.
	deadline := time.Now().Add(workerSpawnStartupTimeout)
	for !sp.WorkerRegistered(subID) {
		select {
		case err := <-crashCh:
			return agent.SubAgentResult{Task: task, Err: fmt.Errorf("agent-worker exited during startup: %w", err)}, true
		case <-ctx.Done():
			return agent.SubAgentResult{Task: task, Err: ctx.Err()}, true
		default:
		}
		if time.Now().After(deadline) {
			return agent.SubAgentResult{Task: task, Err: errors.New("agent-worker did not register in time")}, true
		}
		time.Sleep(10 * time.Millisecond)
	}

	systemCore := leaf.SystemPrompt
	if systemCore == "" {
		systemCore = f.cfg.Loop.SystemPrompt
	}
	if err := sp.SendWorkerTask(subID, taskID, systemCore, prompt, leaf.Name); err != nil {
		return agent.SubAgentResult{Task: task, Err: err}, true
	}

	wait := sp.RegisterWorkerWait(subID)
	select {
	case res := <-wait:
		if res.Status == "done" {
			return agent.SubAgentResult{Task: task, Result: res.Result}, true
		}
		return agent.SubAgentResult{Task: task, Err: errors.New(res.Result)}, true
	case err := <-crashCh:
		return agent.SubAgentResult{Task: task, Err: fmt.Errorf("agent-worker crashed: %w", err)}, true
	case <-ctx.Done():
		return agent.SubAgentResult{Task: task, Err: ctx.Err()}, true
	}
}
