package runtime

import (
	"fmt"
	"log/slog"
	"strings"
	"time"

	"nine/internal/memory"
)

// SelfReflectionAgentID is the well-known, fixed session ID for the dedicated
// self-reflection session, and the id of the process driving it.
// new_conversation always assigns a generated UUID, so this fixed string can
// never collide.
const SelfReflectionAgentID = "self-reflection"

// BootstrapSelfKV writes initial self/* KV seeds on first start.
// self/learned is intentionally omitted — the first reflection turn creates it.
func BootstrapSelfKV(store *memory.Store, loadedPlugins []string) error {
	_, found, err := store.Get("self/identity")
	if err != nil {
		return fmt.Errorf("check self/identity: %w", err)
	}
	if found {
		return nil // already bootstrapped
	}

	toolList := strings.Join(loadedPlugins, ", ")
	if err := store.Set("self/identity", "Nine is a persistent AI agent daemon. It maintains conversation history, can execute shell commands, manage files, make HTTP requests, browse the web, run background goals and workflows, delegate to sub-agents, and write its own skills. It is self-improving and stores its evolving self-model in the self/ key-value namespace."); err != nil {
		return fmt.Errorf("set self/identity: %w", err)
	}
	if err := store.Set("self/capabilities", "Loaded plugins: "+toolList+". Can use all tools exposed by these plugins."); err != nil {
		return fmt.Errorf("set self/capabilities: %w", err)
	}
	slog.Info("bootstrapped self/* KV keys")
	return nil
}

// ReconcileSelfReflection migrates the legacy global self-reflection process:
// reflection is now per-session, spawned as a child agent on each session's
// turns (reflect_agent.go), so the single global `reflect` process is stopped
// if a previous version left one running. The row and session are kept, so the
// history stays readable. interval is accepted for call-site compatibility and
// no longer creates anything.
func ReconcileSelfReflection(store ProcessBackend, interval time.Duration) error {
	existing, found, err := store.ProcessGet(SelfReflectionAgentID)
	if err != nil {
		return fmt.Errorf("check the legacy self-reflection process: %w", err)
	}
	if !found || existing.State == memory.ProcessStopped {
		return nil
	}
	if _, err := store.ProcessSetState(SelfReflectionAgentID, memory.ProcessStopped); err != nil {
		return fmt.Errorf("stop the legacy self-reflection process: %w", err)
	}
	slog.Info("legacy global self-reflection process stopped; reflection is per-session now (reflect_agent.go)")
	return nil
}
