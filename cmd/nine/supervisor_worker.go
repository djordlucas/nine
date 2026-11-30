package main

import (
	"context"
	"flag"
	"fmt"
	"os"

	"nine/internal/memory"
	"nine/internal/protocol"
	"nine/internal/runtime"
)

// `nine supervisor-worker` is the P4 child for the supervisor's consumer
// (adr/agent-processes.md P4): a long-lived process that is only a client of the
// daemon. Producers still journal supervisor events daemon-side (the daemon owns
// the store); this child follows the journal and handles each `supervisor` event
// through runtime.Supervisor.Handle. Dispatched before the logger/config in
// main, like the other child subcommands.

// supervisorWorkerArgs reports whether argv invokes `nine supervisor-worker`.
func supervisorWorkerArgs(args []string) bool {
	return len(args) >= 1 && args[0] == "supervisor-worker"
}

// supervisorWorkerAndExit runs the supervisor child and never returns.
func supervisorWorkerAndExit() {
	fs := flag.NewFlagSet("supervisor-worker", flag.ExitOnError)
	socket := fs.String("socket", "", "daemon unix socket path (required)")
	_ = fs.Parse(os.Args[2:])
	if *socket == "" {
		fmt.Fprintln(os.Stderr, "nine supervisor-worker: --socket is required — this subcommand is spawned by the daemon, not run directly")
		os.Exit(2)
	}
	if err := runSupervisorWorker(*socket, nil); err != nil {
		fmt.Fprintln(os.Stderr, "supervisor-worker:", err)
		os.Exit(1)
	}
}

// runSupervisorWorker follows the daemon journal and handles supervisor events.
// handle is nil in production (runtime.Supervisor.Handle is used); tests inject
// one. Resume is at-least-once from seq 0 with a tail — a restarted child may
// re-handle recent events, which Handle tolerates (it logs; reactions must be
// idempotent, as with any journal redelivery).
func runSupervisorWorker(socket string, handle func(protocol.JournalEvent)) error {
	cl, err := protocol.Connect(socket)
	if err != nil {
		return fmt.Errorf("connect: %w", err)
	}
	defer cl.Close() //nolint:errcheck
	sup := runtime.NewSupervisor(0)
	if handle == nil {
		handle = func(ev protocol.JournalEvent) {
			_ = sup.Handle(context.Background(), memory.SessionEvent{
				Seq: ev.Seq, AgentID: ev.AgentID, Type: ev.Type, Payload: ev.Payload,
			})
		}
	}
	if _, _, err := cl.FollowJournal(0, 100); err != nil {
		return fmt.Errorf("follow journal: %w", err)
	}
	for {
		evs, err := cl.NextJournal()
		if err != nil {
			return fmt.Errorf("journal: %w", err)
		}
		for _, ev := range evs {
			if ev.Type == "supervisor" {
				handle(ev)
			}
		}
	}
}
