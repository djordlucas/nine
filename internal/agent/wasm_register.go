//go:build wasip1 || wasip2 || tinygo

package agent

import (
	"context"

	"nine/internal/llm"
)

// Wasm build of the agent loop: a wasm module is a pure client of the daemon
// (adr/wasm-agents.md) — it owns no SQLite store, so the store-backed tools
// (memory, docs, skills, goals, board, queued, workflow, workspace spill) are
// not registered locally; the daemon's dispatcher serves them. Only the types
// the rest of the package references are provided here.

// WorkspaceHit is one search hit in the workspace index.
type WorkspaceHit struct {
	Path  string `json:"path"`
	Score int    `json:"score"`
}

// WorkspaceBackend is the workspace index, as the dispatcher needs it.
type WorkspaceBackend interface {
	Search(ctx context.Context, query, pathPrefix string, limit int) (hits []WorkspaceHit, skipped int, scanned bool, err error)
	List(ctx context.Context, prefix, pattern, changedSince string, limit int) (string, error)
}

// SetWorkspace installs the workspace index. A wasm module has no local index;
// list_files is served through the daemon, so this is a no-op.
func (d *Dispatcher) SetWorkspace(ws WorkspaceBackend) {}

// Tool defs for the store-backed tools, empty in the wasm build: the daemon's
// dispatcher owns them (see register_*.go for the native definitions).
var (
	memoryToolDefs   = []llm.ToolDef{}
	skillToolDefs    = []llm.ToolDef{}
	docsToolDefs     = []llm.ToolDef{}
	workflowToolDefs = []llm.ToolDef{}
	goalToolDefs     = []llm.ToolDef{}
	queuedToolDefs   = []llm.ToolDef{}
	workspaceToolDefs = []llm.ToolDef{}
	boardToolDefs    = []llm.ToolDef{}
)
