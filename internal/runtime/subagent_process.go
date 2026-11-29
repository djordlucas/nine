package runtime

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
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

// WorkerDispatcher builds the dispatcher a registered agent-worker child's
// tool calls run through (adr/agent-processes.md, review finding 2): the same
// core tools a loop gets, bound to the child's agent id and pruned to its
// leaf role's allowlist, with approval gates owned by the parent session —
// exactly what an in-process sub-agent loop gets from build().
func (f *AgentBuilder) WorkerDispatcher(agentID, roleName, parentID string) *agent.Dispatcher {
	leaf := f.roles.ResolveLeaf(roleName)
	lc := f.cfg.Loop
	d := agent.New()
	if lc.Mgr != nil {
		for _, p := range lc.Mgr.Running() {
			if p != nil {
				d.RegisterPlugin(lc.Mgr, p)
			}
		}
	}
	f.registerCoreTools(d, lc, agentID, nil, nil)
	if !leaf.AllTools {
		allow := append([]string{"gap_report"}, leaf.Tools...)
		allow = append(allow, coreToolNames...)
		allow = append(allow, "tool_list", "doc_read", "doc_search")
		d.RestrictTo(allow)
	}
	// Approval gates inherit the parent session as owner (R-HITL.5), so a gated
	// tool a process child reaches for is still put to the human watching the
	// spawning conversation — delegation is not a way around require_approval.
	gate := gateCtx{owner: parentID, origin: fmt.Sprintf("sub-agent %q (process)", leaf.Name)}
	if !gate.gated() || !f.cfg.GateSubAgents {
		gate = gateCtx{}
	}
	if gate.gated() && f.cfg.HITL != nil && len(f.cfg.ApprovalTools) > 0 {
		f.registerApprovalGates(d, agentID, gate)
	}
	return d
}

// runSubAgentProcess runs one sub-agent as a child process and returns its
// result. Falls back to an error the caller maps to the in-process path when no
// spawner is wired.
func (f *AgentBuilder) runSubAgentProcess(ctx context.Context, parentID, task, subID, taskID string, leaf Role, prompt string) (agent.SubAgentResult, bool) {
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
	cmd := exec.Command(exe, "agent-worker", "--socket", sp.SocketPath(), "--agent-id", subID, "--role", leaf.Name, "--parent", parentID) //nolint:gosec // exe is this binary
	// Resource cap (adr/agent-processes.md, Limits): [agents].max_memory_mb is
	// handed to the child via env — never argv, which ps exposes — and the child
	// applies it as RLIMIT_AS at startup.
	if f.cfg.WorkerMaxMemoryMB > 0 {
		cmd.Env = append(os.Environ(), fmt.Sprintf("NINE_AGENT_WORKER_MAX_AS_MB=%d", f.cfg.WorkerMaxMemoryMB))
	}
	// The child's stdout/stderr go to the daemon's own log destination, not a
	// terminal; the daemon owns its children's output like its own (same as
	// EnsureDaemon for the daemon itself).
	if err := cmd.Start(); err != nil {
		return agent.SubAgentResult{Task: task, Err: fmt.Errorf("spawn agent-worker: %w", err)}, true
	}
	writeWorkerPid(sp.SocketPath(), subID, cmd.Process.Pid) // reaped at next boot if this daemon crashes
	watch := proc.WatchProcess(cmd)
	crashCh := make(chan error, 1)
	go func() { crashCh <- watch.Wait() }()
	stop := func() {
		defer os.Remove(filepath.Join(workerPidDir(sp.SocketPath()), proc.SocketSafe(subID)+".pid")) //nolint:errcheck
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
	// Register the wait before delivering the task: a fast child could
	// otherwise deliver worker_result in between, and with no waiter registered
	// the result would be dropped and this run would hang until ctx timeout.
	wait := sp.RegisterWorkerWait(subID)
	if err := sp.SendWorkerTask(subID, taskID, systemCore, prompt, leaf.Name); err != nil {
		return agent.SubAgentResult{Task: task, Err: err}, true
	}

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
