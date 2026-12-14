package main

import (
	"flag"
	"fmt"
	"os"
	"strconv"
	"syscall"

	"nine/internal/protocol"
	"nine/internal/worker"
)

// `nine agent-worker` is the child half of adr/agent-processes.md: one spawned
// sub-agent loop as an OS process. It is dispatched before the logger and
// config load in main, like `nine mcp serve` — it is spawned by the daemon,
// never run directly. The loop itself lives in internal/worker so the wasm
// module (cmd/agentwasm) runs the same code over bridged stdio.

// agentWorkerArgs reports whether argv invokes `nine agent-worker`.
func agentWorkerArgs(args []string) bool {
	return len(args) >= 1 && args[0] == "agent-worker"
}

// agentWorkerAndExit runs one agent-worker child and never returns.
func agentWorkerAndExit() {
	fs := flag.NewFlagSet("agent-worker", flag.ExitOnError)
	socket := fs.String("socket", "", "daemon unix socket path (required)")
	agentID := fs.String("agent-id", "", "agent id this worker runs as (required)")
	role := fs.String("role", "executor", "resolved leaf role")
	parent := fs.String("parent", "", "spawning session's agent id (owns approval gates)")
	_ = fs.Parse(os.Args[2:])
	if *socket == "" || *agentID == "" {
		fmt.Fprintln(os.Stderr, "nine agent-worker: --socket and --agent-id are required — this subcommand is spawned by the daemon, not run directly")
		os.Exit(2)
	}
	if err := applyWorkerRlimits(); err != nil {
		fmt.Fprintln(os.Stderr, "agent-worker: rlimit:", err)
		os.Exit(1)
	}
	cl, err := protocol.Connect(*socket)
	if err != nil {
		fmt.Fprintln(os.Stderr, "agent-worker: connect:", err)
		os.Exit(1)
	}
	defer cl.Close() //nolint:errcheck
	if err := worker.Run(cl, *agentID, *role, *parent); err != nil {
		fmt.Fprintln(os.Stderr, "agent-worker:", err)
		os.Exit(1)
	}
}

// applyWorkerRlimits applies the daemon-passed resource caps. The daemon sets
// NINE_AGENT_WORKER_MAX_AS_MB from [agents].max_memory_mb; the child applies it
// itself so the cap holds even if the spawner's env handling changes
// (adr/agent-processes.md, Limits). 0/unset means no cap.
func applyWorkerRlimits() error {
	raw := os.Getenv("NINE_AGENT_WORKER_MAX_AS_MB")
	if raw == "" {
		return nil
	}
	mb, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || mb <= 0 {
		return nil
	}
	limit := syscall.Rlimit{Cur: uint64(mb) * 1024 * 1024, Max: uint64(mb) * 1024 * 1024}
	// An unprivileged process cannot raise the hard limit: clamp the cap to
	// what the daemon inherited instead of failing startup.
	var cur syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_AS, &cur); err == nil {
		if limit.Max > cur.Max {
			limit.Max = cur.Max
		}
		if limit.Cur > limit.Max {
			limit.Cur = limit.Max
		}
	}
	if err := syscall.Setrlimit(syscall.RLIMIT_AS, &limit); err != nil {
		return fmt.Errorf("RLIMIT_AS %d MB: %w", mb, err)
	}
	return nil
}
