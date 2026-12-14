package runtime

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"

	"nine/internal/wasmassets"
)

// runWasmOneshot executes a Wasm module once in the wasm-runner (never in the
// daemon process) with no filesystem or network capabilities, and returns the
// module's stdout (adr/wasm-agents.md §4, go_run). The runner is spawned per
// call in --oneshot mode with WASI stdio inherited, so the runner's captured
// stdout is the module's stdout.
func runWasmOneshot(ctx context.Context, wasm []byte, format string) (string, error) {
	runnerBin, cleanup, err := resolveRunnerBin()
	if err != nil {
		return "", err
	}
	defer cleanup()

	hs, _ := json.Marshal(map[string]string{
		"module_b64": base64.StdEncoding.EncodeToString(wasm),
		"format":     format,
	})
	cmd := exec.CommandContext(ctx, runnerBin, "--oneshot") //nolint:gosec // Nine-resolved runner binary
	cmd.Stdin = newLineReader(append(hs, '\n'))
	out, err := cmd.Output()
	if err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		return "", fmt.Errorf("wasm-runner: %w", err)
	}
	return string(out), nil
}

// resolveRunnerBin finds nine-wasm-runner: NINE_WASM_RUNNER_BIN, then next to
// the nine binary, then the embedded copy (wasmassets tag, materialized into a
// private 0700 dir as a read-only 0500 binary). The returned cleanup removes a
// materialized copy. On-disk runners that are group/world-writable are logged
// as a warning — swapping them would hand the swapper the daemon's worker socket.
func resolveRunnerBin() (string, func(), error) {
	noop := func() {}
	check := func(p string) (string, func(), error) {
		if w := wasmassets.CheckRunnerPerms(p); w != "" {
			slog.Warn(w) //nolint:gosec // G706: the path in w went through logsafe.Value
		}
		return p, noop, nil
	}
	if v := os.Getenv("NINE_WASM_RUNNER_BIN"); v != "" {
		return check(v)
	}
	if exe, err := os.Executable(); err == nil {
		candidate := filepath.Join(filepath.Dir(exe), "nine-wasm-runner")
		if fileExists(candidate) {
			return check(candidate)
		}
	}
	if p, cleanupFn, err := wasmassets.MaterializeRunner(); p != "" {
		return p, cleanupFn, err
	}
	return "", noop, fmt.Errorf("wasm-runner binary not found (set NINE_WASM_RUNNER_BIN or build with -tags wasmassets)")
}

type lineReader struct {
	b []byte
}

func newLineReader(b []byte) *lineReader { return &lineReader{b: b} }

func (r *lineReader) Read(p []byte) (int, error) {
	if len(r.b) == 0 {
		return 0, io.EOF
	}
	n := copy(p, r.b)
	r.b = r.b[n:]
	return n, nil
}
