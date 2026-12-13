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
)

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

	runnerBin := f.cfg.wasmRunnerBin
	if runnerBin == "" {
		exe, err := os.Executable()
		if err != nil {
			return agent.SubAgentResult{Task: task, Err: err}, true
		}
		runnerBin = filepath.Join(filepath.Dir(exe), "nine-wasm-runner")
	}
	modulePath := f.cfg.wasmAgentModule
	if modulePath == "" {
		exe, err := os.Executable()
		if err != nil {
			return agent.SubAgentResult{Task: task, Err: err}, true
		}
		modulePath = filepath.Join(filepath.Dir(exe), "agent-wasip1.wasm")
	}
	moduleBytes, err := os.ReadFile(modulePath) //nolint:gosec // operator-configured path
	if err != nil {
		return agent.SubAgentResult{Task: task, Err: fmt.Errorf("read wasm agent module: %w", err)}, true
	}
	format := "wasip1"
	if strings.HasSuffix(modulePath, "wasip2.wasm") {
		format = "wasip2"
	}

	cmd := exec.Command(runnerBin, "--socket", sp.SocketPath(), "--agent-id", subID, "--role", leaf.Name, "--parent", parentID) //nolint:gosec // operator-configured runner
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return agent.SubAgentResult{Task: task, Err: err}, true
	}
	if err := cmd.Start(); err != nil {
		return agent.SubAgentResult{Task: task, Err: fmt.Errorf("spawn wasm-runner: %w", err)}, true
	}
	// The runner reads the module handshake as the first stdin line.
	hs, _ := json.Marshal(map[string]string{
		"module_b64": base64.StdEncoding.EncodeToString(moduleBytes),
		"format":     format,
	})
	if _, err := stdin.Write(append(hs, '\n')); err != nil {
		_ = cmd.Process.Kill()
		return agent.SubAgentResult{Task: task, Err: fmt.Errorf("write module handshake: %w", err)}, true
	}

	writeWorkerPid(sp.SocketPath(), subID, cmd.Process.Pid)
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

