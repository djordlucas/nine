//go:build !wasip1 && !wasip2 && !tinygo

package protocol

import (
	"os/exec"
	"syscall"
)

// detachSession puts the spawned daemon in a new session, so closing the
// terminal does not send it SIGHUP.
func detachSession(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}
