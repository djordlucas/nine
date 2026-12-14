package runtime

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"nine/internal/agent"
	"nine/internal/proc"
	"nine/internal/wasmassets"
)

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

// workerSpawnStartupTimeout bounds how long the spawner waits for the wasm
// worker to register before failing the run.
const workerSpawnStartupTimeout = 10 * time.Second

// SetWorkerSpawner wires the daemon's worker-spawner surface into the builder
// (called from assembly, where both exist).
func (f *AgentBuilder) SetWorkerSpawner(sp WorkerSpawner) {
	f.workerSpawner.Store(&sp)
}

// SetWorkerBin overrides the nine binary used for worker children (tests).
func (f *AgentBuilder) SetWorkerBin(path string) { f.workerBin = path }

// WorkerDispatcher builds the dispatcher a registered wasm worker's tool calls
// run through (adr/wasm-agents.md): the same core tools a loop gets, bound to
// the worker's agent id and pruned to its leaf role's allowlist, with approval
// gates owned by the parent session — the wasm module forwards every tool call
// here over the bridged socket.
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
	// tool a wasm worker reaches for is still put to the human watching the
	// spawning conversation — delegation is not a way around require_approval.
	gate := gateCtx{owner: parentID, origin: fmt.Sprintf("sub-agent %q (wasm)", leaf.Name)}
	if !gate.gated() || !f.cfg.GateSubAgents {
		gate = gateCtx{}
	}
	if gate.gated() && f.cfg.HITL != nil && len(f.cfg.ApprovalTools) > 0 {
		f.registerApprovalGates(d, agentID, gate)
	}
	return d
}

// runSubAgentWasm runs one sub-agent loop as a Wasm module inside the
// wasm-runner child (adr/wasm-agents.md, spawn = "wasm"). The daemon execs the
// runner binary, hands it the embedded agent module over stdin, and the
// runner bridges the daemon's worker socket to the module's stdio — so from
// here on the protocol is identical to spawn = "process".
func (f *AgentBuilder) runSubAgentWasm(ctx context.Context, parentID, task, subID, taskID string, leaf Role, prompt string) (agent.SubAgentResult, bool) {
	spPtr := f.workerSpawner.Load()
	if spPtr == nil {
		return agent.SubAgentResult{}, false
	}
	sp := *spPtr

	// A test hook replaces the runner exec entirely, so skip runner/module
	// resolution when one is installed.
	if f.spawnWorkerHook != nil {
		stop, crashCh, err := f.spawnWasmWorker(sp, subID, leaf.Name, parentID, "", nil, "")
		if err != nil {
			return agent.SubAgentResult{Task: task, Err: err}, true
		}
		return f.driveWasmWorker(ctx, sp, parentID, task, subID, taskID, leaf, prompt, stop, crashCh)
	}

	// Resolution order: configured path, then next to the nine binary, then
	// the assets embedded at build time (wasmassets tag) — the runner binary
	// is materialized to a 0700 temp file, removed on shutdown
	// (adr/wasm-agents.md).
	runnerBin := f.cfg.wasmRunnerBin
	runnerCleanup := ""
	if runnerBin == "" {
		if exe, err := os.Executable(); err == nil {
			runnerBin = filepath.Join(filepath.Dir(exe), "nine-wasm-runner")
		}
	}
	if runnerBin == "" || !fileExists(runnerBin) {
		if embedded := wasmassets.RunnerBinary(); embedded != nil {
			tmp, err := os.CreateTemp("", "nine-wasm-runner-*")
			if err != nil {
				return agent.SubAgentResult{Task: task, Err: err}, true
			}
			if _, err := tmp.Write(embedded); err != nil {
				tmp.Close()
				os.Remove(tmp.Name())
				return agent.SubAgentResult{Task: task, Err: err}, true
			}
			tmp.Close()
			os.Chmod(tmp.Name(), 0o700) //nolint:errcheck,gosec // G302: the materialized runner binary must be executable
			runnerBin = tmp.Name()
			runnerCleanup = tmp.Name()
		}
	}
	if runnerBin == "" || !fileExists(runnerBin) {
		return agent.SubAgentResult{Task: task, Err: errors.New("wasm-runner binary not found (set NINE_WASM_RUNNER_BIN or build with -tags wasmassets)")}, true
	}

	var moduleBytes []byte
	format := "wasip1"
	if f.cfg.wasmAgentModule != "" {
		b, err := os.ReadFile(f.cfg.wasmAgentModule) //nolint:gosec // operator-configured path
		if err != nil {
			return agent.SubAgentResult{Task: task, Err: fmt.Errorf("read wasm agent module: %w", err)}, true
		}
		moduleBytes = b
		if strings.HasSuffix(f.cfg.wasmAgentModule, "wasip2.wasm") {
			format = "wasip2"
		}
	} else if exe, err := os.Executable(); err == nil {
		for _, cand := range []struct {
			name   string
			format string
		}{{"agent-wasip2.wasm", "wasip2"}, {"agent-wasip1.wasm", "wasip1"}} {
			p := filepath.Join(filepath.Dir(exe), cand.name)
			if b, err := os.ReadFile(p); err == nil {
				moduleBytes = b
				format = cand.format
				break
			}
		}
	}
	if moduleBytes == nil {
		if b, f2 := wasmassets.AgentModule(); b != nil {
			moduleBytes, format = b, f2
		}
	}
	if moduleBytes == nil {
		return agent.SubAgentResult{Task: task, Err: errors.New("wasm agent module not found (set NINE_WASM_AGENT_MODULE or build with -tags wasmassets)")}, true
	}
	defer func() {
		if runnerCleanup != "" {
			os.Remove(runnerCleanup) //nolint:errcheck
		}
	}()

	// Spawn the worker. Production always execs the wasm-runner; tests may
	// inject spawnWorkerHook to drive a worker over the socket without the
	// runner binary (wasm stays the only production spawn mode).
	stop, crashCh, err := f.spawnWasmWorker(sp, subID, leaf.Name, parentID, runnerBin, moduleBytes, format)
	if err != nil {
		return agent.SubAgentResult{Task: task, Err: err}, true
	}
	defer stop()
	return f.driveWasmWorker(ctx, sp, parentID, task, subID, taskID, leaf, prompt, stop, crashCh)
}

// driveWasmWorker waits for the spawned worker to register, delivers the task,
// and waits for its worker_result.
func (f *AgentBuilder) driveWasmWorker(ctx context.Context, sp WorkerSpawner, parentID, task, subID, taskID string, leaf Role, prompt string, stop func(), crashCh chan error) (agent.SubAgentResult, bool) {
	defer stop()

	deadline := time.Now().Add(workerSpawnStartupTimeout)
	for !sp.WorkerRegistered(subID) {
		select {
		case err := <-crashCh:
			return agent.SubAgentResult{Task: task, Err: fmt.Errorf("wasm-runner exited during startup: %w", err)}, true
		case <-ctx.Done():
			return agent.SubAgentResult{Task: task, Err: ctx.Err()}, true
		default:
		}
		if time.Now().After(deadline) {
			return agent.SubAgentResult{Task: task, Err: errors.New("wasm-runner did not register in time")}, true
		}
		time.Sleep(10 * time.Millisecond)
	}

	systemCore := leaf.SystemPrompt
	if systemCore == "" {
		systemCore = f.cfg.Loop.SystemPrompt
	}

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
		return agent.SubAgentResult{Task: task, Err: fmt.Errorf("wasm-runner crashed: %w", err)}, true
	case <-ctx.Done():
		return agent.SubAgentResult{Task: task, Err: ctx.Err()}, true
	}
}


// spawnWasmWorker starts one wasm worker for subID and returns its stop func
// and crash channel. Production execs the wasm-runner with the module on stdin;
// f.spawnWorkerHook (set by the eval harness in unit tests) replaces that with
// an in-process worker over the same socket — wasm remains the only production
// spawn mode either way.
func (f *AgentBuilder) spawnWasmWorker(sp WorkerSpawner, subID, role, parentID, runnerBin string, moduleBytes []byte, format string) (stop func(), crashCh chan error, err error) {
	if f.spawnWorkerHook != nil {
		return f.spawnWorkerHook(sp.SocketPath(), subID, role, parentID)
	}
	cmd := exec.Command(runnerBin, "--socket", sp.SocketPath(), "--agent-id", subID, "--role", role, "--parent", parentID) //nolint:gosec // operator-configured runner
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, nil, fmt.Errorf("spawn wasm-runner: %w", err)
	}
	// The runner reads the module handshake as the first stdin line.
	hs, _ := json.Marshal(map[string]interface{}{
		"module_b64":    base64.StdEncoding.EncodeToString(moduleBytes),
		"format":        format,
		"max_memory_mb": f.cfg.WorkerMaxMemoryMB, // linear-memory cap in the runner (adr/wasm-agents.md §2)
	})
	if _, werr := stdin.Write(append(hs, '\n')); werr != nil {
		_ = cmd.Process.Kill()
		return nil, nil, fmt.Errorf("write module handshake: %w", werr)
	}

	writeWorkerPid(sp.SocketPath(), subID, cmd.Process.Pid)
	watch := proc.WatchProcess(cmd)
	crashCh = make(chan error, 1)
	go func() { crashCh <- watch.Wait() }()
	stop = func() {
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
	return stop, crashCh, nil
}

// SetSpawnWorkerHook installs a test-only replacement for exec'ing the
// wasm-runner (see spawnWasmWorker). Production code never calls it.
func (f *AgentBuilder) SetSpawnWorkerHook(hook func(socketPath, subID, role, parentID string) (stop func(), crashCh chan error, err error)) {
	f.spawnWorkerHook = hook
}

// runSubAgentInProcess is the test-only executor behind inProcessSpawn: it
// builds the sub-agent loop with the same gate inheritance the wasm path gets
// from the parent session, and runs it in-process. Production never takes it.
func (f *AgentBuilder) runSubAgentInProcess(ctx context.Context, parentID, task, subID, taskID string, leaf Role, prompt string, gate gateCtx, depthGuard int) agent.SubAgentResult {
	loop := f.build(subID, leaf, depthGuard-1, f.subGate(gate, leaf.Name, task), nil)
	res, err := loop.Run(ctx, prompt)
	return agent.SubAgentResult{Task: task, Result: res, Err: err}
}

// SetInProcessSpawnForTests makes sub-agent loops run in-process instead of
// exec'ing the wasm-runner — a test double only; production is wasm-only.
func (f *AgentBuilder) SetInProcessSpawnForTests() { f.inProcessSpawn = true }
