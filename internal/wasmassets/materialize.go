package wasmassets

import (
	"fmt"
	"os"
	"path/filepath"

	"nine/internal/logsafe"
)

// MaterializeRunner writes the embedded wasm-runner binary into a fresh private
// directory and returns its path plus a cleanup func. The directory is 0700
// and the binary 0500 (read+execute, not writable), so the artifact the daemon
// execs is neither listable nor modifiable by anyone else — unlike a loose
// file in the shared temp dir (adr/wasm-agents.md §security).
//
// Returns ("", nil, nil) when nine was built without the wasmassets tag; the
// caller then resolves the runner from disk.
func MaterializeRunner() (path string, cleanup func(), err error) {
	embedded := RunnerBinary()
	if embedded == nil {
		return "", nil, nil
	}
	dir, err := os.MkdirTemp("", "nine-wasmassets-")
	if err != nil {
		return "", nil, err
	}
	if err := os.Chmod(dir, 0o700); err != nil { //nolint:gosec // G302: private dir, owner-only
		os.RemoveAll(dir)
		return "", nil, err
	}
	path = filepath.Join(dir, "nine-wasm-runner")
	// 0500: read+execute for the owner, no write — the daemon execs this.
	if err := os.WriteFile(path, embedded, 0o500); err != nil { //nolint:gosec // G302: read+execute, no write
		os.RemoveAll(dir)
		return "", nil, err
	}
	if err := os.Chmod(path, 0o500); err != nil { //nolint:gosec // G302: read+execute, no write. WriteFile honors umask; force it
		os.RemoveAll(dir)
		return "", nil, err
	}
	return path, func() { os.RemoveAll(dir) }, nil
}

// CheckRunnerPerms warns when an on-disk runner (NINE_WASM_RUNNER_BIN or next
// to the nine binary) is writable by group/others: swapping it would hand the
// swapper the daemon's worker socket. Returns an error string for logging, or
// "" when the permissions look sane.
func CheckRunnerPerms(path string) string {
	fi, err := os.Stat(path)
	if err != nil {
		return ""
	}
	if fi.Mode().Perm()&0o022 != 0 {
		return fmt.Sprintf("wasm-runner %s is group/world-writable (%o) — set it read-only (adr/wasm-agents.md §security)", logsafe.Value(path), fi.Mode().Perm())
	}
	return ""
}
