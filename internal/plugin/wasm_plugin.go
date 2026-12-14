package plugin

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"

	"nine/internal/wasmassets"
)

// StartWasm starts a Wasm plugin module (adr/wasm-agents.md P3): the module is
// hosted by the wasm-runner child (one wasmtime instance), which listens on
// the plugin's Unix socket and bridges it to the module's stdio — the module
// itself never touches a socket. The MCP handshake on the socket is identical
// to a native plugin's, so everything downstream (dispatcher, roster, cache
// dir) is unchanged.
func (m *Manager) StartWasm(name, modulePath, format string, extraEnv ...string) (*Plugin, error) {
	if m.IsDisabled(name) {
		return nil, fmt.Errorf("%q: %w", name, ErrPluginDisabled)
	}

	runnerBin, cleanup, err := resolveWasmRunnerBin(m)
	if err != nil {
		return nil, err
	}
	defer cleanup()

	moduleBytes, err := os.ReadFile(modulePath) //nolint:gosec // operator-configured manifest path
	if err != nil {
		return nil, fmt.Errorf("read wasm module: %w", err)
	}

	if err := os.MkdirAll(socketDir, 0o700); err != nil {
		return nil, fmt.Errorf("create socket dir: %w", err)
	}
	socketPath, err := allocSocketPath(name)
	if err != nil {
		return nil, err
	}

	env := append([]string{}, m.env...)
	env = append(env, extraEnv...)
	cacheDir, ephemeral, err := m.allocCacheDir(name)
	if err != nil {
		return nil, err
	}
	if cacheDir != "" {
		env = append(env, "NINE_PLUGIN_CACHE_DIR="+cacheDir, "NINE_PLUGIN_CACHE_PERSISTENT="+persistentEnv(!ephemeral))
	}
	env = append(env, "NINE_PLUGIN_SOCKET="+socketPath)

	cmd := exec.Command(runnerBin, "--listen", socketPath) //nolint:gosec // runner is a Nine-resolved binary
	cmd.Env = append(sanitizedHostEnv(), env...)
	cmd.Stderr = os.Stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start wasm-runner: %w", err)
	}
	// The runner reads the module handshake as the first stdin line.
	hs, _ := json.Marshal(map[string]string{
		"module_b64": base64.StdEncoding.EncodeToString(moduleBytes),
		"format":     format,
	})
	watch := watchProcess(cmd)
	if _, err := stdin.Write(append(hs, '\n')); err != nil {
		cmd.Process.Kill() //nolint:errcheck
		watch.wait()       //nolint:errcheck
		return nil, fmt.Errorf("write module handshake: %w", err)
	}
	cleanupFn := func() {
		cmd.Process.Kill() //nolint:errcheck
		watch.wait()       //nolint:errcheck
		os.Remove(socketPath)
		if ephemeral && cacheDir != "" {
			os.RemoveAll(cacheDir) //nolint:errcheck
		}
	}

	if err := waitForSocket(socketPath, socketReadyTimeout, watch); err != nil {
		cleanupFn()
		return nil, err
	}
	desc, mconn, err := handshakeSocket(socketPath)
	if err != nil {
		cleanupFn()
		return nil, err
	}

	p := &Plugin{Name: name, client: newMCPClient(name, socketPath, cmd, watch, mconn),
		Tools: desc.Tools, MaxConcurrent: desc.MaxConcurrent,
		cacheDir: cacheDir, cacheEphemeral: ephemeral}
	m.track(p)
	slog.Info("plugin started", "name", name, "transport", "wasm", "format", format, "tools", len(desc.Tools), "max_concurrent", desc.MaxConcurrent)
	return p, nil
}

// resolveWasmRunnerBin finds the nine-wasm-runner binary: NINE_WASM_RUNNER_BIN,
// then next to the nine binary, then the copy embedded at build time
// (wasmassets tag), materialized to a 0700 temp file. The returned cleanup
// removes a materialized temp file.
func resolveWasmRunnerBin(m *Manager) (bin string, cleanup func(), err error) {
	cleanup = func() {}
	if v := os.Getenv("NINE_WASM_RUNNER_BIN"); v != "" {
		return v, cleanup, nil
	}
	if nineBin, berr := m.builtinBinary(); berr == nil {
		candidate := filepath.Join(filepath.Dir(nineBin), "nine-wasm-runner")
		if fileExists(candidate) {
			return candidate, cleanup, nil
		}
	}
	if embedded := wasmassets.RunnerBinary(); embedded != nil {
		tmp, terr := os.CreateTemp("", "nine-wasm-runner-*")
		if terr != nil {
			return "", cleanup, terr
		}
		if _, werr := tmp.Write(embedded); werr != nil {
			tmp.Close()
			os.Remove(tmp.Name())
			return "", cleanup, werr
		}
		tmp.Close()
		os.Chmod(tmp.Name(), 0o700) //nolint:errcheck,gosec // G302: the materialized runner binary must be executable
		return tmp.Name(), func() { os.Remove(tmp.Name()) }, nil
	}
	return "", cleanup, fmt.Errorf("wasm-runner binary not found (set NINE_WASM_RUNNER_BIN or build with -tags wasmassets)")
}
