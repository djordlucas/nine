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
			os.Chmod(tmp.Name(), 0o700) //nolint:errcheck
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

	cmd := exec.Command(runnerBin, "--socket", sp.SocketPath(), "--agent-id", subID, "--role", leaf.Name, "--parent", parentID) //nolint:gosec // operator-configured runner
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return agent.SubAgentResult{Task: task, Err: err}, true
	}
	if err := cmd.Start(); err != nil {
		return agent.SubAgentResult{Task: task, Err: fmt.Errorf("spawn wasm-runner: %w", err)}, true
	}
	// The runner reads the module handshake as the first stdin line.
	hs, _ := json.Marshal(map[string]interface{}{
		"module_b64":     base64.StdEncoding.EncodeToString(moduleBytes),
		"format":         format,
		"max_memory_mb":  f.cfg.WorkerMaxMemoryMB, // linear-memory cap in the runner (adr/wasm-agents.md §2)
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

