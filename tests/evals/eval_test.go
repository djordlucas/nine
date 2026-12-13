// Package evals_test is the runnable entry point for the Nine eval suite
// (docs/evals.md §8). It has three layers, each gated by how much infrastructure
// it needs:
//
//   - TestCasesValidate — loads and validates every case; no infra. Always runs.
//   - TestReplayFixtures — Track R: replays every recorded fixture and asserts the
//     reproduced answers equal the recorded ones. No live model, no database, no
//     plugins. Runs on every PR.
//   - TestLiveMatrix — Track L: the live model matrix. Gated by NINE_EVALS_LIVE=1
//     and a model list (and plugins for tool cases).
//
// Layout (docs/evals.md §8):
//
//	tests/evals/cases/     the case corpus (*.yaml)
//	tests/evals/replay/    recorded Track-R fixtures (<id>/journal.json)
//	tests/evals/reports/   JSON + rendered grid per live run
package evals_test

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"nine/tests/evals/runner"
)

const (
	casesDir   = "cases"
	replayRoot = "replay"
	reportsDir = "reports"
)

// TestCasesValidate loads the whole corpus, which validates every case against
// the schema (docs/evals.md §2). A malformed or duplicate-id case fails here.
func TestCasesValidate(t *testing.T) {
	cases, err := runner.LoadCases(casesDir)
	if err != nil {
		t.Fatalf("load cases: %v", err)
	}
	if len(cases) == 0 {
		t.Fatal("no cases found")
	}
	t.Logf("loaded %d cases", len(cases))
}

// TestReplayFixtures runs Track R for every replay/both case that has a recorded
// fixture. It is deterministic and infra-free — the every-PR gate.
func TestReplayFixtures(t *testing.T) {
	cases, err := runner.LoadCases(casesDir)
	if err != nil {
		t.Fatalf("load cases: %v", err)
	}
	ran := 0
	for _, c := range cases {
		if c.Track != runner.TrackReplay && c.Track != runner.TrackBoth {
			continue
		}
		dir := runner.ReplayDir(replayRoot, c.ID)
		if _, err := os.Stat(filepath.Join(dir, "journal.json")); err != nil {
			t.Logf("skip %s: no fixture recorded yet", c.ID)
			continue
		}
		ran++
		t.Run(c.ID, func(t *testing.T) {
			rr, err := runner.ReplayFixture(context.Background(), dir)
			if err != nil {
				t.Fatalf("replay: %v", err)
			}
			if !rr.Pass() {
				t.Fatalf("replay diverged from recorded: %s", rr.Divergence)
			}
		})
	}
	if ran == 0 {
		t.Skip("no recorded fixtures to replay")
	}
}

// TestLiveMatrix runs Track L across the requested models. Opt-in:
//
//	NINE_EVALS_LIVE=1 NINE_EVAL_MODELS=qwen3.5:4b \
//	  NINE_BINARY=$PWD/dist/nine go test ./tests/evals -run TestLiveMatrix
func TestLiveMatrix(t *testing.T) {
	if os.Getenv("NINE_EVALS_LIVE") != "1" {
		t.Skip("live matrix skipped (set NINE_EVALS_LIVE=1 to run)")
	}
	models := splitModels(os.Getenv("NINE_EVAL_MODELS"))
	if len(models) == 0 {
		t.Fatal("set NINE_EVAL_MODELS to a comma-separated model list")
	}

	// Cases that declare an MCP server point at this fixture by name
	// (`${NINE_EVAL_MCP_FIXTURE}`). Built here rather than committed as a binary,
	// and only on the live path, so TestCasesValidate and TestReplayFixtures stay
	// infra-free.
	buildMCPFixture(t)

	cases, err := runner.LoadCases(casesDir)
	if err != nil {
		t.Fatalf("load cases: %v", err)
	}
	if only := os.Getenv("NINE_EVAL_TIER"); only != "" {
		cases = filterTier(cases, only)
	}
	// NINE_EVAL_CASES narrows to specific case ids — the fast loop when
	// iterating on one case rather than running a whole tier.
	if only := os.Getenv("NINE_EVAL_CASES"); only != "" {
		cases = filterIDs(cases, splitModels(only))
		if len(cases) == 0 {
			t.Fatalf("NINE_EVAL_CASES=%q matched no cases", only)
		}
	}

	// NINE_EVAL_TAGS narrows to cases carrying any of the given tags — how
	// `make eval-code` runs every case about code the model writes on models
	// expected to pass them.
	if only := os.Getenv("NINE_EVAL_TAGS"); only != "" {
		cases = filterTags(cases, splitModels(only))
		if len(cases) == 0 {
			t.Fatalf("NINE_EVAL_TAGS=%q matched no cases", only)
		}
	}

	// NINE_EVAL_RUNS overrides every case's repetitions: 1 for a sweep that
	// measures cost or tool use rather than pass rates. Thresholds scale with it.
	if v := os.Getenv("NINE_EVAL_RUNS"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n <= 0 {
			t.Fatalf("NINE_EVAL_RUNS=%q: want a positive integer", v)
		}
		for _, c := range cases {
			c.Runs = n
		}
	}

	// NINE_EVAL_ARMS runs every case once per tool-exposition arm
	// (adr/deferred-tool-schemas.md §7.1); unset runs the default once.
	arms, err := runner.ParseArms(os.Getenv("NINE_EVAL_ARMS"))
	if err != nil {
		t.Fatalf("NINE_EVAL_ARMS: %v", err)
	}

	// NINE_EVAL_AGENTS_SPAWN=process runs the whole matrix with the harness's
	// session.config "agents.spawn" set to "process" — sub-agents spawn as
	// `nine agent-worker` child processes (adr/agent-processes.md) instead of
	// in-process goroutines. "wasm" spawns them as Wasm modules in the
	// wasm-runner child (adr/wasm-agents.md; needs NINE_BINARY plus the runner
	// and agent module next to it, or a -tags wasmassets build). A case's own
	// session.config "agents.spawn" wins. Needs NINE_BINARY: the child is
	// exec'd from it.
	if v := os.Getenv("NINE_EVAL_AGENTS_SPAWN"); v != "" {
		if v != "goroutine" && v != "process" && v != "wasm" {
			t.Fatalf("NINE_EVAL_AGENTS_SPAWN=%q: want goroutine, process or wasm", v)
		}
		for _, c := range cases {
			if _, ok := c.Session.Config["agents.spawn"]; ok {
				continue
			}
			if c.Session.Config == nil {
				c.Session.Config = map[string]any{}
			}
			c.Session.Config["agents.spawn"] = v
		}
	}

	suite := &runner.Suite{
		Harness: &runner.Harness{NineBin: os.Getenv("NINE_BINARY"), Embedder: runner.EvalEmbedder(),
			ContextBudget: runner.EvalContextBudget()},
		Models:      models,
		Arms:        arms,
		ProviderFor: runner.ProviderFor,
		JudgeFn:     runner.NewJudge(runner.ProviderFor),
		ReplayRoot:  replayRoot,
	}

	report := suite.Run(context.Background(), cases)

	stamp := time.Now().UTC().Format("20060102-150405")
	reportPath := filepath.Join(reportsDir, stamp+".json")
	if err := report.WriteJSON(reportPath); err != nil {
		t.Errorf("write report: %v", err)
	}
	t.Logf("report: %s\n\n%s\n%s", reportPath, report.RenderGrid(), report.RenderCost())

	if report.Fatal() {
		t.Fatal("eval suite failed: an at-or-above-class case missed its threshold, or a replay diverged")
	}
}

func splitModels(s string) []string {
	var out []string
	for _, m := range strings.Split(s, ",") {
		if m = strings.TrimSpace(m); m != "" {
			out = append(out, m)
		}
	}
	return out
}

// filterIDs keeps only the cases whose id appears in ids.
func filterIDs(cases []*runner.Case, ids []string) []*runner.Case {
	want := make(map[string]bool, len(ids))
	for _, id := range ids {
		want[id] = true
	}
	var out []*runner.Case
	for _, c := range cases {
		if want[c.ID] {
			out = append(out, c)
		}
	}
	return out
}

func filterTags(cases []*runner.Case, tags []string) []*runner.Case {
	want := make(map[string]bool, len(tags))
	for _, tag := range tags {
		want[tag] = true
	}
	var out []*runner.Case
	for _, c := range cases {
		for _, tag := range c.Tags {
			if want[tag] {
				out = append(out, c)
				break
			}
		}
	}
	return out
}

func filterTier(cases []*runner.Case, tier string) []*runner.Case {
	var out []*runner.Case
	for _, c := range cases {
		if string(c.Tier) == tier {
			out = append(out, c)
		}
	}
	return out
}

// buildMCPFixture compiles the in-repo MCP server fixture and exports its path
// as NINE_EVAL_MCP_FIXTURE for cases that declare `setup.mcp_servers`.
//
// A real third-party server (an npx package) would drag network, a package
// resolve of a minute or more, and someone else's release cadence into a suite
// that is meant to grade the model. The fixture is hermetic and instant, and the
// path under test is identical: the daemon cannot tell one MCP server from
// another. Fidelity against the real thing is covered separately, and
// deliberately out of band, by internal/plugin/mcp_playwright_test.go.
func buildMCPFixture(t *testing.T) {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "testmcpserver")
	cmd := exec.Command("go", "build", "-mod=vendor", "-o", bin, "./internal/mcp/testmcpserver")
	cmd.Dir = moduleRoot(t)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build MCP fixture: %v\n%s", err, out)
	}
	t.Setenv("NINE_EVAL_MCP_FIXTURE", bin)
}

// moduleRoot walks up from the test's working directory to the repo root, so the
// fixture builds by package path regardless of where the suite is invoked from.
func moduleRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("go.mod not found above the test directory")
		}
		dir = parent
	}
}
