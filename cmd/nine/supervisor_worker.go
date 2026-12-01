package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"log/slog"
	"os"

	"nine/internal/protocol"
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

// runSupervisorWorker follows the daemon journal and forwards supervisor events.
// handle is nil in production: each event goes to the daemon's supervisor_event
// verb, which runs the reaction daemon-side (store stays single-owner,
// adr/agent-processes.md P4); tests inject one. Resume is at-least-once from
// seq 0 with a tail — a restarted child may re-forward recent events, which
// the daemon-side reaction tolerates (idempotent by journal seq, R-SUP.6).
func runSupervisorWorker(socket string, handle func(protocol.JournalEvent)) error {
	cl, err := protocol.Connect(socket)
	if err != nil {
		return fmt.Errorf("connect: %w", err)
	}
	defer cl.Close() //nolint:errcheck
	if handle == nil {
		handle = func(ev protocol.JournalEvent) {
			var p struct {
				Kind    string `json:"kind"`
				Payload string `json:"payload"`
			}
			if err := json.Unmarshal(ev.Payload, &p); err != nil {
				slog.Warn("supervisor-worker: undecodable event payload", "seq", ev.Seq, "err", err)
				return
			}
			if err := cl.SupervisorEvent(ev.Seq, ev.AgentID, p.Kind, p.Payload); err != nil {
				slog.Warn("supervisor-worker: forward failed", "seq", ev.Seq, "err", err)
			}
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
