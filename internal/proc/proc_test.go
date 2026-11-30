package proc

import (
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestWatchProcessExit(t *testing.T) {
	cmd := exec.Command("sh", "-c", "exit 3")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	w := WatchProcess(cmd)
	if w.Exited() {
		t.Fatal("Exited true before the process finished")
	}
	if err := w.Wait(); err == nil {
		t.Fatal("Wait = nil, want exit error")
	}
	if !w.Exited() {
		t.Fatal("Exited false after Wait")
	}
	if IsStopSignalErr(w.Wait()) {
		t.Fatal("plain exit reported as stop-signal exit")
	}
}

func TestWatchProcessStopSignal(t *testing.T) {
	cmd := exec.Command("sleep", "30")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	w := WatchProcess(cmd)
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if !IsStopSignalErr(w.Wait()) {
		t.Fatal("SIGTERM exit not reported as stop-signal exit")
	}
}

func TestWaitForSocketDeadProcess(t *testing.T) {
	cmd := exec.Command("sh", "-c", "exit 0")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	w := WatchProcess(cmd)
	sock := filepath.Join(t.TempDir(), "never.sock")
	err := WaitForSocket(sock, 30*time.Second, w)
	if err == nil {
		t.Fatal("WaitForSocket succeeded against a process that exited without listening")
	}
}

func TestWaitForSocketTimeout(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "never.sock")
	start := time.Now()
	if err := WaitForSocket(sock, 200*time.Millisecond, nil); err == nil {
		t.Fatal("WaitForSocket succeeded with no listener")
	}
	if time.Since(start) < 200*time.Millisecond {
		t.Fatal("WaitForSocket returned before the budget expired")
	}
}

func TestAllocSocketPath(t *testing.T) {
	dir := t.TempDir()
	a, err := AllocSocketPath(dir, "mcp:github/evil")
	if err != nil {
		t.Fatal(err)
	}
	b, err := AllocSocketPath(dir, "mcp:github/evil")
	if err != nil {
		t.Fatal(err)
	}
	if a == b {
		t.Fatal("two allocations returned the same path")
	}
	if filepath.Dir(a) != dir {
		t.Fatalf("socket placed outside dir: %s", a)
	}
	if !strings.HasPrefix(filepath.Base(a), "mcp-github-evil.") || !strings.HasSuffix(filepath.Base(a), ".sock") {
		t.Fatalf("unexpected socket name: %s", a)
	}
}
