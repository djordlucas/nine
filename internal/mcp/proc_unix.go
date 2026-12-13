//go:build !wasip1 && !wasip2 && !tinygo

package mcp

import (
	"os/exec"
	"syscall"
)

// setProcGroup puts the spawned MCP server in its own process group so the
// whole tree can be signalled as one.
func setProcGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

// killGroup signals the server's whole process group. Negating the pid is what
// makes it a group signal; it is a no-op once everything has exited.
func killGroup(pid int) {
	syscall.Kill(-pid, syscall.SIGKILL) //nolint:errcheck // best-effort; the group may already be gone
}
