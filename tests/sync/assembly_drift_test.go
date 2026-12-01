package sync

// TestAssemblyConfigParity guards the harness↔production drift failure mode
// (ROADMAP R4, AGENT.md "Sync discipline" rule 2): when a field is added to
// the runtime.AssemblyConfig literal in cmd/nine/daemon.go but not to the one
// in tests/evals/runner/harness.go, it compiles cleanly and the eval harness
// silently grades the zero value — exactly how SpawnAgentsAsProcess shipped
// while evals ran the goroutine path.
//
// The test parses both literals (go/ast, no execution) and fails when a
// production field is neither set by the harness nor listed in harnessOmissions
// below with a reason. A harnessOmissions entry whose field the harness DOES set is
// stale and fails too, so the list cannot rot.
//
// When this test fails after adding a field in cmd/nine/daemon.go: set the
// field in tests/evals/runner/harness.go (mirroring production, or deriving it
// from the case's session.config), or add it to harnessOmissions with the reason it
// is deliberately not mirrored — then run `make eval-replay`.

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"sort"
	"testing"
)

const (
	productionFile = "cmd/nine/daemon.go"
	harnessFile    = "tests/evals/runner/harness.go"
)

// harnessOmissions lists production AssemblyConfig fields the eval harness
// deliberately does not set, with the reason. Keep it minimal — a field that
// changes runtime behavior belongs in the harness, not here.
//nolint:gosec // G101: keys like "MaxTokens" trip the credential pattern; these are AssemblyConfig field names, not secrets
var harnessOmissions = map[string]string{
	// Per-agent SQLite layout: the harness runs one in-memory store per case.
	"AgentStores": "harness uses a single in-memory store per case",
	// Reply-token cap: the harness bounds runs by the case's timeout instead.
	"MaxTokens": "harness caps by case timeout_seconds, not reply tokens",
	// Telemetry label only; no runtime behavior.
	"Runtime": "version/label string, no behavior",
	// Job-queue sizing and plumbing: cases run few jobs and never wait on them.
	"MaxJobsPerConversation": "job-queue cap, zero-safe for eval volume",
	"MaxJobsTotal":           "job-queue cap, zero-safe for eval volume",
	"JobWaiters":             "job-wait plumbing, unused by scripted providers",
	"JobMinDelayMS":          "job scheduling delay, unused by scripted providers",
	"JobWorkers":             "job worker pool size, unused by scripted providers",
	// Planning modes: no case enables planning; zero means off, as before.
	"PlanApproval": "no case exercises plan approval; zero = off",
	"PlanMode":     "no case exercises plan mode; zero = off",
	// Delegation depth: the harness relies on the assembly default.
	"MaxDelegationDepth": "harness uses the Assemble default",
	// Process-runner sizing: the harness sets MaxRunning per case; budget and
	// depth stay at the assembly defaults.
	"ProcessBudget": "harness sets processes.max_running only; budget at default",
	"MaxDepth":      "process nesting cap; at default in the harness",
}

// assemblyConfigFields parses file and returns the union of field names set in
// every runtime.AssemblyConfig composite literal in it.
func assemblyConfigFields(t *testing.T, file string) []string {
	t.Helper()
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, file, nil, 0)
	if err != nil {
		t.Fatalf("parse %s: %v", file, err)
	}
	var fields []string
	seen := map[string]bool{}
	ast.Inspect(f, func(n ast.Node) bool {
		lit, ok := n.(*ast.CompositeLit)
		if !ok {
			return true
		}
		sel, ok := lit.Type.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != "AssemblyConfig" {
			return true
		}
		x, ok := sel.X.(*ast.Ident)
		if !ok || x.Name != "runtime" {
			return true
		}
		for _, elt := range lit.Elts {
			kv, ok := elt.(*ast.KeyValueExpr)
			if !ok {
				continue
			}
			if key, ok := kv.Key.(*ast.Ident); ok && !seen[key.Name] {
				seen[key.Name] = true
				fields = append(fields, key.Name)
			}
		}
		return true
	})
	if len(fields) == 0 {
		t.Fatalf("no runtime.AssemblyConfig literal found in %s", file)
	}
	sort.Strings(fields)
	return fields
}

func TestAssemblyConfigParity(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, productionFile)); err != nil {
		t.Fatalf("run from tests/sync: %v", err)
	}
	prod := assemblyConfigFields(t, filepath.Join(root, productionFile))
	harness := assemblyConfigFields(t, filepath.Join(root, harnessFile))
	harnessSet := map[string]bool{}
	for _, f := range harness {
		harnessSet[f] = true
	}

	var missing []string
	for _, f := range prod {
		if harnessSet[f] {
			continue
		}
		if _, skipped := harnessOmissions[f]; !skipped {
			missing = append(missing, f)
		}
	}
	if len(missing) > 0 {
		t.Errorf("AssemblyConfig fields set in %s but not in %s (and not in harnessOmissions): %v\n"+
			"Set them in the harness (or add a reasoned harnessOmissions entry), then run make eval-replay",
			productionFile, harnessFile, missing)
	}

	// Stale skips: the harness sets the field after all — remove the entry.
	for f := range harnessOmissions {
		if harnessSet[f] {
			t.Errorf("harnessOmissions[%q] is stale: %s now sets the field — remove the skip entry", f, harnessFile)
		}
	}

	// Harness-only fields are fine (e.g. RoleFactory), but list them for review.
	t.Logf("production fields: %v", prod)
	t.Logf("harness-only fields: %v", diff(harness, prod))
}

func diff(a, b []string) []string {
	inB := map[string]bool{}
	for _, x := range b {
		inB[x] = true
	}
	var out []string
	for _, x := range a {
		if !inB[x] {
			out = append(out, x)
		}
	}
	return out
}
