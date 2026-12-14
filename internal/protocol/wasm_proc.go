//go:build wasip1 || wasip2 || tinygo

package protocol

import "os/exec"

// detachSession is a no-op under WASI: a wasm module cannot spawn processes,
// so EnsureDaemon never reaches this path in a wasm build.
func detachSession(cmd *exec.Cmd) {}
