package runtime_test

import (
	"context"
	"testing"
	"time"

	"nine/internal/config"
	"nine/internal/memory"
	"nine/internal/memory/memtest"
	"nine/internal/runtime"
)

// goalDaemon is a daemon with a process store and no socket: goal sessions
// are written as processes, and these tests read the store.
func goalDaemon(t *testing.T) (*runtime.Daemon, *memory.Store) {
	t.Helper()
	store, err := memtest.Open(t)
	if err != nil {
		t.Fatal(err)
	}
	d := runtime.New("", nil, nil)
	d.ConfigureProcesses(store, nil)
	return d, store
}

func TestSpawnGoalSessionRequiresAProcessStore(t *testing.T) {
	d := runtime.New("", nil, nil)
	if _, err := d.SpawnGoalSession(context.Background(), "goal-1", ""); err == nil {
		t.Fatal("SpawnGoalSession without a process store: want error, got nil")
	}
}

// A goal session is the goal's pursue process: live, owning the session whose
// id is the goal's, bound to the goal, waking every PursueIdleInterval.
// Spawning twice keeps one process.
func TestSpawnGoalSessionWritesItsProcessOnce(t *testing.T) {
	d, store := goalDaemon(t)
	for i := 0; i < 2; i++ {
		spawned, err := d.SpawnGoalSession(context.Background(), "goal-1", "")
		if err != nil || !spawned {
			t.Fatalf("SpawnGoalSession #%d = %v, %v", i+1, spawned, err)
		}
	}
	procs, err := store.ProcessesOfSession("goal-1")
	if err != nil || len(procs) != 1 {
		t.Fatalf("processes = %+v, %v; want exactly one", procs, err)
	}
	p := procs[0]
	if p.Tool != "pursue" || p.Mode != memory.ProcessLive || !p.Owner || p.GoalID != "goal-1" ||
		p.Role != runtime.PursueRole || p.IntervalSecs != int(runtime.PursueIdleInterval.Seconds()) {
		t.Errorf("process = %+v", p)
	}
}

// A standing agent's process carries its work role, delegation opt-in and
// trigger; a cron schedule replaces the interval.
func TestSpawnStandingSessionWritesRoleAndTrigger(t *testing.T) {
	d, store := goalDaemon(t)
	if _, err := d.SpawnStandingSession(context.Background(), "sec-watch", "monitor", true, 0, "0 9 * * 1-5", config.BudgetConfig{}); err != nil {
		t.Fatal(err)
	}
	p, found, err := store.ProcessGet("goal:sec-watch")
	if err != nil || !found {
		t.Fatalf("ProcessGet = %v, %v", found, err)
	}
	if p.Role != "monitor" || !p.Delegates || p.Schedule != "0 9 * * 1-5" || p.IntervalSecs != 0 {
		t.Errorf("process = %+v", p)
	}
}

// Teardown removes a standing agent's processes, so nothing starts it again.
func TestTeardownStandingSessionRemovesItsProcesses(t *testing.T) {
	d, store := goalDaemon(t)
	if _, err := d.SpawnStandingSession(context.Background(), "sec-watch", "monitor", false, time.Hour, "", config.BudgetConfig{}); err != nil {
		t.Fatal(err)
	}
	if err := d.TeardownStandingSession(context.Background(), "sec-watch"); err != nil {
		t.Fatal(err)
	}
	if procs, _ := store.ProcessesOfSession("sec-watch"); len(procs) != 0 {
		t.Errorf("processes after teardown = %+v", procs)
	}
	// Idempotent.
	if err := d.TeardownStandingSession(context.Background(), "sec-watch"); err != nil {
		t.Errorf("second teardown: %v", err)
	}
}

// At the MaxGoalSessions cap a new goal gets no process; an existing one is
// still spawnable.
func TestSpawnGoalSessionRespectsMaxGoalSessions(t *testing.T) {
	d, _ := goalDaemon(t)
	d.SetMaxRunning(1)

	if spawned, err := d.SpawnGoalSession(context.Background(), "goal-1", ""); err != nil || !spawned {
		t.Fatalf("SpawnGoalSession(goal-1) = (%v, %v), want (true, nil)", spawned, err)
	}
	if spawned, err := d.SpawnGoalSession(context.Background(), "goal-2", ""); err != nil || spawned {
		t.Errorf("SpawnGoalSession(goal-2) = (%v, %v), want (false, nil) at the cap", spawned, err)
	}
	if spawned, err := d.SpawnGoalSession(context.Background(), "goal-1", ""); err != nil || !spawned {
		t.Errorf("re-spawning goal-1 at the cap = (%v, %v), want (true, nil)", spawned, err)
	}
	if n := d.RunningProcessCountForTest(); n != 1 {
		t.Errorf("active goal sessions = %d, want 1", n)
	}
}

// Reflection is per-session now (child agent, reflect_agent.go): reconcile only
// migrates a legacy global process — it never creates one, and stops one if a
// previous version left it running.
func TestReconcileSelfReflection(t *testing.T) {
	store, err := memtest.Open(t)
	if err != nil {
		t.Fatal(err)
	}
	// Nothing created when no legacy row exists.
	if err := runtime.ReconcileSelfReflection(store, 2*time.Minute); err != nil {
		t.Fatal(err)
	}
	if _, found, _ := store.ProcessGet(runtime.SelfReflectionAgentID); found {
		t.Fatal("reconcile must not create the legacy global reflection process")
	}

	// A legacy running row is stopped, not deleted (history stays readable).
	if err := store.ProcessUpsertDefinition(memory.Process{
		ID: runtime.SelfReflectionAgentID, Tool: "reflect", Mode: memory.ProcessLive,
		SessionID: runtime.SelfReflectionAgentID, Owner: true, Role: runtime.ReflectionRole,
		IntervalSecs: 120,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.ProcessSetState(runtime.SelfReflectionAgentID, memory.ProcessRunning); err != nil {
		t.Fatal(err)
	}
	if err := runtime.ReconcileSelfReflection(store, time.Hour); err != nil {
		t.Fatal(err)
	}
	if p, found, _ := store.ProcessGet(runtime.SelfReflectionAgentID); !found || p.State != memory.ProcessStopped {
		t.Fatalf("legacy process = %+v (found %v), want stopped", p, found)
	}
}

// A recurring goal's process wakes on its cadence: a duration is its interval,
// a cron expression its schedule, and the goal reads the cadence back. A bad
// cadence writes nothing.
func TestSpawnGoalSessionWithACadence(t *testing.T) {
	d, store := goalDaemon(t)
	for _, c := range []struct {
		goal, cadence string
		interval      int
		schedule      string
	}{
		{"daily", "24h", 86400, ""},
		{"mornings", "0 8 * * *", 0, "0 8 * * *"},
	} {
		if err := store.GoalCreate(c.goal, "news", "", "operator"); err != nil {
			t.Fatal(err)
		}
		if _, err := d.SpawnGoalSession(context.Background(), c.goal, c.cadence); err != nil {
			t.Fatalf("SpawnGoalSession(%s, %q): %v", c.goal, c.cadence, err)
		}
		p, _, _ := store.ProcessGet("goal:" + c.goal)
		if p.IntervalSecs != c.interval || p.Schedule != c.schedule {
			t.Errorf("%s: interval %d, schedule %q; want %d, %q", c.goal, p.IntervalSecs, p.Schedule, c.interval, c.schedule)
		}
		g, _ := store.GoalGet(c.goal)
		if g.Schedule != c.cadence {
			t.Errorf("%s: goal schedule %q, want %q", c.goal, g.Schedule, c.cadence)
		}
	}

	if _, err := d.SpawnGoalSession(context.Background(), "bad", "daily"); err == nil {
		t.Error("an unreadable cadence was accepted")
	}
	if _, found, _ := store.ProcessGet("goal:bad"); found {
		t.Error("an unreadable cadence wrote a process")
	}

	// A wake cadence alone, as a [[process]] block gives one, does not make a
	// goal recurring.
	if err := store.GoalCreate("watch", "watch the repo", "", "config"); err != nil {
		t.Fatal(err)
	}
	if _, err := d.SpawnStandingSession(context.Background(), "watch", "", false, time.Hour, "", config.BudgetConfig{}); err != nil {
		t.Fatal(err)
	}
	if g, _ := store.GoalGet("watch"); g.Schedule != "" {
		t.Errorf("a standing agent's every made its goal recurring: %q", g.Schedule)
	}
}
