package main

import (
	"flag"
	"fmt"
	"os"

	"nine/internal/protocol"
)

// `nine indexer-worker` is the P4 child for the related-session indexer
// (adr/agent-processes.md P4): a long-lived process that is only a client of the
// daemon. It follows the journal on one connection and forwards every turn_end
// to the daemon's index_turn verb on another, so the embedder and the store stay
// single-owner in the daemon. Dispatched before the logger/config in main, like
// the other child subcommands.

// indexerWorkerArgs reports whether argv invokes `nine indexer-worker`.
func indexerWorkerArgs(args []string) bool {
	return len(args) >= 1 && args[0] == "indexer-worker"
}

// indexerWorkerAndExit runs the indexer child and never returns.
func indexerWorkerAndExit() {
	fs := flag.NewFlagSet("indexer-worker", flag.ExitOnError)
	socket := fs.String("socket", "", "daemon unix socket path (required)")
	_ = fs.Parse(os.Args[2:])
	if *socket == "" {
		fmt.Fprintln(os.Stderr, "nine indexer-worker: --socket is required — this subcommand is spawned by the daemon, not run directly")
		os.Exit(2)
	}
	if err := runIndexerWorker(*socket); err != nil {
		fmt.Fprintln(os.Stderr, "indexer-worker:", err)
		os.Exit(1)
	}
}

func runIndexerWorker(socket string) error {
	// Two connections: the journal follow owns its connection's read side
	// (NextJournal), so index_turn calls go out on a second one.
	follow, err := protocol.Connect(socket)
	if err != nil {
		return fmt.Errorf("connect (follow): %w", err)
	}
	defer follow.Close() //nolint:errcheck
	calls, err := protocol.Connect(socket)
	if err != nil {
		return fmt.Errorf("connect (calls): %w", err)
	}
	defer calls.Close() //nolint:errcheck
	if err := calls.RegisterAgentWorker("indexer", "", "", os.Getpid()); err != nil {
		return fmt.Errorf("register: %w", err)
	}
	if _, _, err := follow.FollowJournal(0, 100); err != nil {
		return fmt.Errorf("follow journal: %w", err)
	}
	for {
		evs, err := follow.NextJournal()
		if err != nil {
			return fmt.Errorf("journal: %w", err)
		}
		for _, ev := range evs {
			if ev.Type != "turn_end" || len(ev.Payload) == 0 {
				continue
			}
			if err := calls.IndexTurn(ev.AgentID, ev.Payload); err != nil {
				fmt.Fprintln(os.Stderr, "indexer-worker: index_turn:", err)
			}
		}
	}
}
