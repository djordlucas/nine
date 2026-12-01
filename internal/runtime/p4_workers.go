package runtime

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"

	"nine/internal/proc"
	"nine/internal/subscribers"
)

// P4 worker seam (adr/agent-processes.md P4): the supervisor's consumer and the
// related-session indexer can run in-process or as `nine` child processes that
// are only clients of the daemon socket. Both callers — cmd/nine and the eval
// harness — go through StartSupervisor/StartIndexer so the choice is made in
// one place and the harness can exercise the child path with real models.

// StartSupervisor starts the supervisor's event consumer. With
// SupervisorProcess it spawns a `nine supervisor-worker` child; otherwise it
// runs the cursor-backed subscription in-process.
func (a *Assembly) StartSupervisor(ctx context.Context) {
	if a.supervisorProcess && a.workerBin != "" {
		if err := SpawnWorkerChild(a.workerBin, "supervisor-worker", a.socketPath, "supervisor.pid"); err != nil {
			slog.Warn("supervisor-worker spawn failed; running the consumer in-process", "err", err)
			go a.Supervisor.Run(ctx)
		}
		return
	}
	go a.Supervisor.Run(ctx)
}

// StartIndexer starts the related-session indexer. With IndexerProcess (and an
// embedder, since indexing is useless without one) it spawns a
// `nine indexer-worker` child; otherwise, when related sessions are on, it
// registers the in-process subscriber on the daemon.
func (a *Assembly) StartIndexer(ctx context.Context) {
	if !a.relatedSessions {
		return
	}
	if a.embedder == nil {
		slog.Warn("related_sessions_index enabled but no embedder configured; skipping")
		return
	}
	if a.indexerProcess && a.workerBin != "" {
		if err := SpawnWorkerChild(a.workerBin, "indexer-worker", a.socketPath, "indexer.pid"); err != nil {
			slog.Warn("indexer-worker spawn failed; indexing in-process", "err", err)
			a.Daemon.AddSubscriber(subscribers.NewRelatedIndexer(a.store, a.embedder))
		}
		return
	}
	a.Daemon.AddSubscriber(subscribers.NewRelatedIndexer(a.store, a.embedder))
}

// SpawnWorkerChild execs `bin subcommand --socket socketPath` as a supervised
// child and records its pid under <socket dir>/workers/<pidName> so the boot
// sweep reaps it if the daemon crashes (adr/agent-processes.md §5).
func SpawnWorkerChild(bin, subcommand, socketPath, pidName string) error {
	cmd := exec.Command(bin, subcommand, "--socket", socketPath) //nolint:gosec // bin is this binary or NINE_BINARY in tests
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("%s: spawn: %w", subcommand, err)
	}
	proc.WatchProcess(cmd)
	dir := filepath.Join(filepath.Dir(socketPath), "workers")
	if err := os.MkdirAll(dir, 0o700); err == nil {
		_ = os.WriteFile(filepath.Join(dir, pidName), []byte(fmt.Sprintf("%d", cmd.Process.Pid)), 0o600)
	}
	slog.Info("worker child started", "subcommand", subcommand, "pid", cmd.Process.Pid)
	return nil
}
