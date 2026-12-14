package wasmassets

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCheckRunnerPerms(t *testing.T) {
	dir := t.TempDir()
	writable := filepath.Join(dir, "runner-writable")
	if err := os.WriteFile(writable, []byte("x"), 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(writable, 0o777); err != nil { //nolint:gosec // G302: test fixture, deliberately world-writable. umask strips write bits
		t.Fatal(err)
	}
	if w := CheckRunnerPerms(writable); w == "" {
		t.Error("world-readable+writable runner should warn")
	}
	ro := filepath.Join(dir, "runner-ro")
	if err := os.WriteFile(ro, []byte("x"), 0o500); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(ro, 0o500); err != nil { //nolint:gosec // G302: test fixture, deliberately read-only
		t.Fatal(err)
	}
	if w := CheckRunnerPerms(ro); w != "" {
		t.Errorf("0500 runner should not warn, got %q", w)
	}
	if w := CheckRunnerPerms(filepath.Join(dir, "missing")); w != "" {
		t.Errorf("missing file should not warn, got %q", w)
	}
}
