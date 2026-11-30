package plugin

import (
	"os/exec"
	"time"

	"nine/internal/proc"
)

// Process supervision helpers for spawned plugin children live in
// internal/proc (adr/agent-processes.md §3) so the agent spawner supervises
// children identically. The names below keep the plugin package's call sites
// and tests unchanged.

const stopGrace = proc.StopGrace

// procWatch wraps proc.Watch with the lowercase accessors the plugin package
// uses internally.
type procWatch struct{ *proc.Watch }

func (w *procWatch) wait() error  { return w.Wait() }
func (w *procWatch) exited() bool { return w.Exited() }

// watchProcess reaps cmd in the background. Call it immediately after Start.
func watchProcess(cmd *exec.Cmd) *procWatch { return &procWatch{proc.WatchProcess(cmd)} }

// waitForSocket dials the plugin socket until it accepts a connection, the
// process dies, or the budget expires.
func waitForSocket(socketPath string, timeout time.Duration, watch *procWatch) error {
	return proc.WaitForSocket(socketPath, timeout, watch.Watch)
}

// isStopSignalErr reports whether err is a process exit caused by the SIGTERM
// or SIGKILL that stop sent.
func isStopSignalErr(err error) bool { return proc.IsStopSignalErr(err) }
