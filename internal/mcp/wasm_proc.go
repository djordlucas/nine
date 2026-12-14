//go:build wasip1 || wasip2 || tinygo

package mcp

import "os/exec"

// setProcGroup is a no-op under WASI: a wasm module cannot spawn processes.
func setProcGroup(cmd *exec.Cmd) {}

// killGroup is a no-op under WASI: there is no process group to signal.
func killGroup(pid int) {}
