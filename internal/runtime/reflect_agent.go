package runtime

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"nine/internal/memory"
)

// Per-agent self-reflection (adr/wasm-agents.md, wasm-only spawn): instead of
// one global reflect process reading the whole journal, each top-level session
// gets its own reflection, spawned as a child agent (a wasm worker) after its
// turns, throttled to the configured cadence. The child reflects on that
// session's own journal slice only.

// reflectionMark is the per-session throttle state: when reflection last ran
// for the session and the journal seq it already digested.
type reflectionMark struct {
	at  time.Time
	seq int64
}

// reflectionMarks lives on the AgentBuilder (daemon-wide, in memory — a daemon
// restart simply reflects once per session on its next turn).
type reflectionMarks struct {
	mu   sync.Mutex
	last map[string]reflectionMark
}

// SpawnReflection runs one reflection for parentID as a child agent, if the
// cadence allows. interval <= 0 means reflection is off. It never recurses:
// reflection children run through the wasm worker path, which does not post
// agent_completes, and the legacy global session id is skipped explicitly.
func (f *AgentBuilder) SpawnReflection(ctx context.Context, parentID string, interval time.Duration) {
	if interval <= 0 || parentID == "" || parentID == SelfReflectionAgentID {
		return
	}
	f.refl.mu.Lock()
	if f.refl.last == nil {
		f.refl.last = map[string]reflectionMark{}
	}
	m := f.refl.last[parentID]
	if !m.at.IsZero() && time.Since(m.at) < interval {
		f.refl.mu.Unlock()
		return
	}
	f.refl.mu.Unlock()

	digest, last, err := f.sessionDigest(parentID, m.seq)
	if err != nil {
		slog.Warn("reflection: read session journal", "session", parentID, "err", err)
		return
	}
	f.refl.mu.Lock()
	if digest == "" {
		// Nothing new: advance the journal cursor but don't start the
		// cadence clock — the baseline turn must not count as a reflection.
		f.refl.last[parentID] = reflectionMark{at: m.at, seq: last}
		f.refl.mu.Unlock()
		return
	}
	f.refl.last[parentID] = reflectionMark{at: time.Now(), seq: last}
	f.refl.mu.Unlock()

	leaf := f.roles.ResolveLeaf(ReflectionRole)
	subID := "reflect-" + parentID
	taskID := memory.NewID()
	task := fmt.Sprintf("Reflect on your own recent activity and update your self-model notes. Recent activity:\n%s", digest)
	res, ok := f.runSubAgentWasm(ctx, parentID, task, subID, taskID, leaf, task)
	if !ok {
		slog.Warn("reflection: no worker spawner", "session", parentID)
		return
	}
	if res.Err != nil {
		slog.Warn("reflection child failed", "session", parentID, "err", res.Err)
		return
	}
	slog.Info("reflection child done", "session", parentID, "sub_id", subID, "result_len", len(res.Result))
}

// sessionDigest summarizes one session's own journal events after seq — the
// per-agent counterpart of the old global activityDigest (reflect_digest.go).
// Returns "" when the session has no new events.
func (f *AgentBuilder) sessionDigest(agentID string, after int64) (string, int64, error) {
	if f.agentMemory == nil {
		return "", after, fmt.Errorf("no store wired")
	}
	store := f.agentMemory(agentID)
	if after == 0 {
		seq, err := store.LastEventSeq(agentID)
		if err != nil {
			return "", after, err
		}
		after = seq // first reflection: establish the baseline, digest nothing yet
		return "", after, nil
	}
	var (
		last   = after
		turns  int
		tools  = map[string]int{}
		errs   int
		read   int
		digested bool
	)
	for read < digestMaxEvents {
		evs, err := store.SessionEventsAfter(last, digestPageSize)
		if err != nil {
			return "", after, err
		}
		if len(evs) == 0 {
			break
		}
		for _, e := range evs {
			last = e.Seq
			if e.AgentID != agentID {
				continue
			}
			digested = true
			switch e.Type {
			case "turn_end":
				turns++
			case "tool_end":
				tools["tools"]++
			case "error", "turn_failed":
				errs++
			}
		}
		read += len(evs)
	}
	if !digested {
		return "", last, nil
	}
	d := fmt.Sprintf("session %s since seq %d: %d turns, %d tool calls, %d errors", agentID, after, turns, tools["tools"], errs)
	return d, last, nil
}
