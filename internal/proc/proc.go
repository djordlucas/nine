// Package proc holds process supervision helpers for spawned child processes
// (plugins, agent workers): the single reaper for an exec.Cmd, socket-readiness
// polling, SIGTERM-then-SIGKILL stop semantics, and Unix socket path allocation.
// It is shared by internal/plugin and the agent spawner so both supervise
// children identically (adr/agent-processes.md §3).
package proc

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// StopGrace is how long Stop waits for a SIGTERM'd child to exit before SIGKILL.
const StopGrace = 2 * time.Second

// Watch owns the one permitted Wait on a spawned process.
//
// exec.Cmd allows Wait to be called exactly once, which used to make the exit
// status available to anyone but the caller who reaped it. Startup needs it
// (a child that dies before listening must be reported as dead, not as slow)
// and so does stop. Reaping once here and fanning the result out over a closed
// channel gives both, without either racing the other for the single Wait.
type Watch struct {
	done chan struct{} // closed once the process has exited and been reaped
	err  error         // the Wait result; safe to read only after done is closed
}

// WatchProcess reaps cmd in the background. Call it immediately after Start.
func WatchProcess(cmd *exec.Cmd) *Watch {
	w := &Watch{done: make(chan struct{})}
	go func() {
		w.err = cmd.Wait()
		close(w.done) // publishes w.err to every later reader
	}()
	return w
}

// Exited reports whether the process is already gone, without blocking.
func (w *Watch) Exited() bool {
	select {
	case <-w.done:
		return true
	default:
		return false
	}
}

// Done closes when the process has exited and been reaped; selectable, unlike
// Wait, so a supervisor can watch for a crash alongside other channels.
func (w *Watch) Done() <-chan struct{} { return w.done }

// Wait blocks until the process exits and returns the Wait result.
func (w *Watch) Wait() error {
	<-w.done
	return w.err
}

// WaitForSocket dials the socket until it accepts a connection, the process
// dies, or the budget expires.
//
// Watching for death matters as much as the timeout. A child that exits during
// startup — a missing shared library, a bad argument, an immediate panic —
// used to be reported only after the full budget elapsed, and reported as
// "socket not ready", which describes the symptom and hides the cause. Now it
// fails at once and says the process exited.
//
// The budget therefore only governs the remaining case: alive, but not
// listening yet. Waiting longer there costs nothing when things are healthy,
// because this returns as soon as the dial succeeds — it is a poll, not a
// sleep.
func WaitForSocket(socketPath string, timeout time.Duration, watch *Watch) error {
	deadline := time.Now().Add(timeout)
	for {
		conn, err := net.Dial("unix", socketPath)
		if err == nil {
			conn.Close() //nolint:errcheck
			return nil
		}
		if watch != nil && watch.Exited() {
			return fmt.Errorf("process exited during startup before listening on %s: %w",
				socketPath, watch.Wait())
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("socket %s not ready after %s: %w", socketPath, timeout, err)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// IsStopSignalErr reports whether err is a process exit caused by the SIGTERM
// or SIGKILL that stop sent.
func IsStopSignalErr(err error) bool {
	var ee *exec.ExitError
	if !errors.As(err, &ee) {
		return false
	}
	ws, ok := ee.Sys().(syscall.WaitStatus)
	return ok && ws.Signaled() && (ws.Signal() == syscall.SIGTERM || ws.Signal() == syscall.SIGKILL)
}

// AllocSocketPath returns a unique short socket path under dir for a child
// named name. The random suffix keeps concurrent spawns from colliding; the
// name is sanitized because a name is not a path — a separator in one would
// silently place the socket somewhere other than dir, which the macOS sun_path
// limit exists to keep short and predictable.
func AllocSocketPath(dir, name string) (string, error) {
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", fmt.Errorf("alloc socket path: %w", err)
	}
	return filepath.Join(dir, fmt.Sprintf("%s.%s.sock", SocketSafe(name), hex.EncodeToString(b[:]))), nil
}

// SocketSafe reduces a name to characters safe in a filename.
func SocketSafe(name string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
			return r
		default:
			return '-'
		}
	}, name)
}
