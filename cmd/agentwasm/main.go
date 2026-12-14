//go:build wasip1 || wasip2 || tinygo

// Command agentwasm is the wasm half of adr/wasm-agents.md: the same
// sub-agent worker loop as `nine agent-worker` (internal/worker), compiled
// to a WASI module. The wasm-runner bridges this module's stdin/stdout to
// the daemon socket, so the module speaks the daemon protocol over
// protocol.ConnectIO and needs no sockets of its own.
package main

import (
	"flag"
	"fmt"
	"os"

	"nine/internal/protocol"
	"nine/internal/worker"
)

func main() {
	fs := flag.NewFlagSet("agentwasm", flag.ExitOnError)
	agentID := fs.String("agent-id", "", "agent id this worker runs as (required)")
	role := fs.String("role", "executor", "resolved leaf role")
	parent := fs.String("parent", "", "spawning session's agent id (owns approval gates)")
	_ = fs.Parse(os.Args[1:])
	if *agentID == "" {
		fmt.Fprintln(os.Stderr, "agentwasm: --agent-id is required — this module is spawned by the daemon via the wasm-runner, not run directly")
		os.Exit(2)
	}
	cl := protocol.ConnectIO(os.Stdin, os.Stdout)
	defer cl.Close() //nolint:errcheck
	if err := worker.Run(cl, *agentID, *role, *parent); err != nil {
		fmt.Fprintln(os.Stderr, "agentwasm:", err)
		os.Exit(1)
	}
}
