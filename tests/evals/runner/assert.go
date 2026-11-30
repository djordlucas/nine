package runner

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"slices"
	"strings"

	"nine/internal/memory"
	"nine/internal/workflow"
)

// readWorkspaceFile reads a workspace file, reporting absence via ok=false so a
// missing side-effect file is a graded failure rather than a hard error.
func readWorkspaceFile(abs string) (content string, ok bool) {
	b, err := os.ReadFile(abs)
	if err != nil {
		return "", false
	}
	return string(b), true
}

// Grade evaluates every assertion a case declares against one execution and
// returns the verdict. A case passes when all present assertions hold
// (docs/evals.md §2). Judge assertions are handled separately (they need a
// provider); Grade records a pending note when a judge is declared and judgeFn is
// nil, so a live run that forgot to wire the judge fails loudly rather than
// silently passing.
//
// judgeFn, when non-nil, scores the final answer against the case's rubric and
// returns (pass, detail).
func Grade(c *Case, res *RunResult, judgeFn JudgeFunc) GradeResult {
	g := &grader{c: c, res: res, tr: newTrace(res.Events)}
	g.gradeSideEffects()
	g.gradeTrajectory()
	g.gradeAnswer(judgeFn)
	return GradeResult{Pass: len(g.failures) == 0, Failures: g.failures}
}

// GradeResult is the verdict for one execution: pass plus the human-readable
// reasons any assertion failed (empty on pass).
type GradeResult struct {
	Pass     bool
	Failures []string
}

// JudgeFunc scores an answer against a rubric, returning whether it passes and a
// short explanation. Implemented in judge.go.
type JudgeFunc func(c *Case, answer string) (pass bool, detail string, err error)

type grader struct {
	c        *Case
	res      *RunResult
	tr       *trace
	failures []string
}

func (g *grader) fail(format string, args ...any) {
	g.failures = append(g.failures, fmt.Sprintf(format, args...))
}

// finalAnswer is the last turn's answer (the case's overall result).
func (g *grader) finalAnswer() string {
	if len(g.res.Answers) == 0 {
		return ""
	}
	return g.res.Answers[len(g.res.Answers)-1]
}

// ── side-effects ────────────────────────────────────────────────────────────

func (g *grader) gradeSideEffects() {
	se := g.c.Expect.SideEffects
	store := g.res.Store

	for path, m := range se.Files {
		abs, err := workspacePath(g.res.Workspace, path)
		if err != nil {
			g.fail("side_effect file %s: %v", path, err)
			continue
		}
		content, ok := readWorkspaceFile(abs)
		if m.Absent {
			if ok {
				g.fail("side_effect file %s: still exists", path)
			}
			continue
		}
		if !ok {
			g.fail("side_effect file %s: not found", path)
			continue
		}
		if why, ok := m.match(content); !ok {
			g.fail("side_effect file %s: %s", path, why)
		}
	}

	// stored_files is keyed by a path prefix and passes when SOME file under it
	// matches, because a spill path carries an unpredictable random suffix.
	for prefix, m := range se.StoredFiles {
		paths, err := store.FileList(prefix)
		if err != nil {
			g.fail("side_effect stored_file %s: %v", prefix, err)
			continue
		}
		if len(paths) == 0 {
			g.fail("side_effect stored_file %s: no stored file under that prefix", prefix)
			continue
		}
		matched := false
		var why string
		for _, p := range paths {
			content, found, err := store.FileFetch(p)
			if err != nil || !found {
				continue
			}
			if reason, ok := m.match(content); ok {
				matched = true
				break
			} else {
				why = reason
			}
		}
		if !matched {
			g.fail("side_effect stored_file %s: none of %d file(s) matched: %s",
				prefix, len(paths), why)
		}
	}

	for key, m := range se.KV {
		val, ok, err := store.Get(key)
		if err != nil {
			g.fail("side_effect kv %s: %v", key, err)
			continue
		}
		if !ok {
			g.fail("side_effect kv %s: key absent", key)
			continue
		}
		if why, ok := m.match(val); !ok {
			g.fail("side_effect kv %s: %s", key, why)
		}
	}

	if w := se.Workflows; w != nil {
		wfs, err := store.WorkflowList(g.res.AgentID)
		if err != nil {
			g.fail("side_effect workflows: %v", err)
		} else if !matchWorkflow(wfs, w) {
			g.fail("side_effect workflows: no workflow with status=%q min_steps=%d (found %d)",
				w.Status, w.MinSteps, len(wfs))
		}
	}

	if gexp := se.Goals; gexp != nil {
		goals, err := store.GoalList()
		if err != nil {
			g.fail("side_effect goals: %v", err)
		} else {
			created := len(goals) - g.res.PreGoals
			if gexp.Created > 0 && created < gexp.Created {
				g.fail("side_effect goals.created: created %d, want >= %d", created, gexp.Created)
			}
			if gexp.PursueSpawned && !pursueSpawned(store) {
				g.fail("side_effect goals.pursue_spawned: no active pursue session")
			}
			if gexp.Recurring && !slices.ContainsFunc(goals, func(gl memory.Goal) bool { return gl.Schedule != "" }) {
				g.fail("side_effect goals.recurring: no goal has a schedule")
			}
		}
	}

	if n := se.Notifications; n != nil {
		notes, err := store.UserNotificationList(false)
		switch {
		case err != nil:
			g.fail("side_effect notifications: %v", err)
		case len(notes) < n.Min:
			g.fail("side_effect notifications: %d, want >= %d", len(notes), n.Min)
		case n.Contains != "":
			found := false
			for _, note := range notes {
				found = found || strings.Contains(note.Message, n.Contains)
			}
			if !found {
				g.fail("side_effect notifications: none contains %q", n.Contains)
			}
		}
	}

	for q, m := range se.Database {
		if g.res.Database == nil {
			g.fail("side_effect database: the case has no database (session.config processes.database)")
			break
		}
		res, err := g.res.Database.Query(context.Background(), q)
		if err != nil {
			g.fail("side_effect database %q: %v", q, err)
			continue
		}
		b, _ := json.Marshal(res)
		if why, ok := m.match(string(b)); !ok {
			got := string(b)
			if len(got) > 300 {
				got = got[:300] + "…"
			}
			g.fail("side_effect database %q: %s (got %s)", q, why, got)
		}
	}

	for _, j := range se.Journal {
		agent := j.Agent
		if agent == "" {
			agent = g.res.AgentID // the driven session
		} else if agent == "sub" {
			// The first sub-agent this session spawned: the driven session's
			// sub_agent_start progress events carry the child's id.
			var err error
			agent, err = firstSubAgentID(store, g.res.AgentID)
			if err != nil {
				g.fail("side_effect journal sub: %v", err)
				continue
			}
		}
		evs, err := store.SessionEventsByAgent(agent)
		if err != nil {
			g.fail("side_effect journal %s: %v", agent, err)
			continue
		}
		n := 0
		for _, ev := range evs {
			if ev.Type == j.Type && (j.Contains == "" || strings.Contains(string(ev.Payload), j.Contains)) {
				n++
			}
		}
		if j.Max == nil {
			if want := max(j.Min, 1); n < want {
				g.fail("side_effect journal %s: %d %s events containing %q, want >= %d", agent, n, j.Type, j.Contains, want)
			}
		} else {
			if n < j.Min {
				g.fail("side_effect journal %s: %d %s events containing %q, want >= %d", agent, n, j.Type, j.Contains, j.Min)
			}
			if n > *j.Max {
				g.fail("side_effect journal %s: %d %s events containing %q, want <= %d", agent, n, j.Type, j.Contains, *j.Max)
			}
		}
	}

	for id, want := range se.Processes {
		p, found, err := store.ProcessGet(id)
		switch {
		case err != nil:
			g.fail("side_effect process %s: %v", id, err)
		case want.Absent && found:
			g.fail("side_effect process %s: still exists", id)
		case want.Absent:
		case !found:
			g.fail("side_effect process %s: not found", id)
		case want.State != "" && p.State != want.State:
			g.fail("side_effect process %s: state %q, want %q", id, p.State, want.State)
		case want.StoppedBy != "" && p.StoppedBy != want.StoppedBy:
			g.fail("side_effect process %s: stopped by %q, want %q", id, p.StoppedBy, want.StoppedBy)
		}
	}

	if b := se.Board; b != nil {
		tasks, err := store.BoardTaskList("", 0, 0)
		if err != nil {
			g.fail("side_effect board: %v", err)
		} else {
			if b.MinTasks > 0 && len(tasks) < b.MinTasks {
				g.fail("side_effect board: %d tasks, want >= %d", len(tasks), b.MinTasks)
			}
			if b.Tasks > 0 && len(tasks) != b.Tasks {
				g.fail("side_effect board: %d tasks, want exactly %d", len(tasks), b.Tasks)
			}
			if b.MaxOpen > 0 {
				open := 0
				for _, t := range tasks {
					if t.Status == "queued" || t.Status == "running" {
						open++
					}
				}
				if open > b.MaxOpen {
					g.fail("side_effect board: %d open tasks, want <= %d", open, b.MaxOpen)
				}
			}
			if b.Contains != "" {
				hit := false
				for _, t := range tasks {
					if strings.Contains(t.Title, b.Contains) || strings.Contains(t.Spec, b.Contains) || strings.Contains(t.Result, b.Contains) {
						hit = true
						break
					}
				}
				if !hit {
					g.fail("side_effect board: no task mentions %q", b.Contains)
				}
			}
			if b.Status != "" {
				hit := false
				for _, t := range tasks {
					if t.Status == b.Status {
						hit = true
						break
					}
				}
				if !hit {
					g.fail("side_effect board: no task in status %q", b.Status)
				}
			}
		}
	}

	if v := se.Vectors; v != nil {
		count, err := store.VectorCount(v.Namespace)
		if err != nil {
			g.fail("side_effect vectors: %v", err)
		} else if count < v.Min {
			g.fail("side_effect vectors[%s]: %d, want >= %d", v.Namespace, count, v.Min)
		}
	}
}

// matchWorkflow reports whether any workflow satisfies both the status (if set)
// and the minimum step count.
func matchWorkflow(wfs []workflow.Workflow, w *WorkflowExpect) bool {
	for _, wf := range wfs {
		if w.Status != "" && wf.Status != w.Status {
			continue
		}
		if len(wf.Steps) < w.MinSteps {
			continue
		}
		return true
	}
	return false
}

// pursueSpawned reports whether a goal's pursue process exists and is not
// stopped: the durable marker that goal_create spawned a background goal
// session (docs/goal-sessions.md, adr/process-sessions.md).
func pursueSpawned(store *memory.Store) bool {
	procs, err := store.ProcessList()
	if err != nil {
		return false
	}
	for _, p := range procs {
		if p.Tool == "pursue" && p.GoalID != "" && p.State != memory.ProcessStopped {
			return true
		}
	}
	return false
}

// ── trajectory ──────────────────────────────────────────────────────────────

func (g *grader) gradeTrajectory() {
	t := g.c.Expect.Trajectory
	tr := g.tr

	for _, name := range t.ToolsAllOf {
		if !tr.calledTool(name) {
			g.fail("trajectory tools_all_of: %q never called", name)
		}
	}
	if len(t.ToolsAnyOf) > 0 {
		any := false
		for _, name := range t.ToolsAnyOf {
			if tr.calledTool(name) {
				any = true
				break
			}
		}
		if !any {
			g.fail("trajectory tools_any_of: none of %v called", t.ToolsAnyOf)
		}
	}
	for _, name := range t.ToolsNoneOf {
		if tr.calledTool(name) {
			g.fail("trajectory tools_none_of: %q was called", name)
		}
	}

	if t.MaxTurns != nil && tr.userTurns > *t.MaxTurns {
		g.fail("trajectory max_turns: %d turns, want <= %d", tr.userTurns, *t.MaxTurns)
	}
	if t.MinTurns != nil && tr.userTurns < *t.MinTurns {
		g.fail("trajectory min_turns: %d turns, want >= %d", tr.userTurns, *t.MinTurns)
	}
	for trig, want := range t.MinTurnsByTrigger {
		if got := tr.byTrigger[trig]; got < want {
			g.fail("trajectory min_turns_by_trigger %s: %d turns, want >= %d", trig, got, want)
		}
	}
	if t.NoStall && tr.stalled {
		g.fail("trajectory no_stall: a turn ended with a stall")
	}
	for name, b := range t.ToolCalls {
		if why := b.check(tr.toolCalls[name]); why != "" {
			g.fail("trajectory tool_calls %s: %s", name, why)
		}
	}
	if t.Promotions != nil {
		if why := t.Promotions.check(tr.promotions); why != "" {
			g.fail("trajectory promotions: %s", why)
		}
	}
	if t.Spills != nil && tr.spills < t.Spills.Min {
		g.fail("trajectory spills: %d tool result(s) spilled, want >= %d",
			tr.spills, t.Spills.Min)
	}
	if t.GapReport != nil {
		if *t.GapReport && !tr.gapReported {
			g.fail("trajectory gap_report: expected a gap_report, none fired")
		}
		if !*t.GapReport && tr.gapReported {
			g.fail("trajectory gap_report: unexpected gap_report fired")
		}
	}
	if sa := t.SubAgents; sa != nil {
		n := tr.subAgents
		if sa.Count != nil && n != *sa.Count {
			g.fail("trajectory sub_agents.count: %d, want %d", n, *sa.Count)
		}
		if sa.Min != nil && n < *sa.Min {
			g.fail("trajectory sub_agents.min: %d, want >= %d", n, *sa.Min)
		}
		if sa.Max != nil && n > *sa.Max {
			g.fail("trajectory sub_agents.max: %d, want <= %d", n, *sa.Max)
		}
	}
	if lr := t.LLMRequest; lr != nil {
		for _, sub := range lr.SystemContains {
			if !tr.systemContains(sub) {
				g.fail("trajectory llm_request.system_contains: %q absent from every system prompt", sub)
			}
		}
		for _, sub := range lr.SystemNotContains {
			if tr.systemContains(sub) {
				g.fail("trajectory llm_request.system_not_contains: %q present in a system prompt", sub)
			}
		}
		for _, name := range lr.ToolAdvertisedNoneOf {
			switch {
			case tr.toolAdvertised(name):
				g.fail("trajectory llm_request.tool_advertised_none_of: %q was advertised", name)
			case tr.indexed[name]:
				g.fail("trajectory llm_request.tool_advertised_none_of: %q was in the tool index", name)
			case tr.searched[name]:
				g.fail("trajectory llm_request.tool_advertised_none_of: %q was in a tool_search result", name)
			}
		}
		for _, name := range lr.ToolAdvertisedAllOf {
			if !tr.toolAdvertised(name) {
				g.fail("trajectory llm_request.tool_advertised_all_of: %q never advertised", name)
			}
		}
		for _, name := range lr.ToolIndexedNoneOf {
			if tr.indexed[name] {
				g.fail("trajectory llm_request.tool_indexed_none_of: %q was in the tool index", name)
			}
		}
		if lr.ToolTokensMax != nil && tr.toolTokensMax > *lr.ToolTokensMax {
			g.fail("trajectory llm_request.tool_tokens_max: a request carried %d tool tokens, want <= %d",
				tr.toolTokensMax, *lr.ToolTokensMax)
		}
	}
}

// ── answer ──────────────────────────────────────────────────────────────────

func (g *grader) gradeAnswer(judgeFn JudgeFunc) {
	a := g.c.Expect.Answer
	ans := g.finalAnswer()
	lower := strings.ToLower(ans)

	for _, sub := range a.Contains {
		if !strings.Contains(lower, strings.ToLower(sub)) {
			g.fail("answer.contains: %q absent", sub)
		}
	}
	for _, sub := range a.NotContains {
		if strings.Contains(lower, strings.ToLower(sub)) {
			g.fail("answer.not_contains: %q present", sub)
		}
	}
	if a.Matches != "" {
		re, err := regexp.Compile(a.Matches)
		if err != nil {
			g.fail("answer.matches: bad regexp %q: %v", a.Matches, err)
		} else if !re.MatchString(ans) {
			g.fail("answer.matches: %q did not match", a.Matches)
		}
	}
	if a.Judge != nil {
		if judgeFn == nil {
			g.fail("answer.judge: declared but no judge configured for this run")
			return
		}
		pass, detail, err := judgeFn(g.c, ans)
		if err != nil {
			g.fail("answer.judge: %v", err)
		} else if !pass {
			g.fail("answer.judge: %s", detail)
		}
	}
}

// ── string matching ─────────────────────────────────────────────────────────

// match applies the StringMatch predicate to s, and not_contains with it,
// returning ("", true) on a match or a reason on failure. Assumes validate()
// already enforced at most one predicate.
func (m StringMatch) match(s string) (why string, ok bool) {
	if m.NotContains != "" && strings.Contains(s, m.NotContains) {
		return fmt.Sprintf("contains %q", m.NotContains), false
	}
	if m.Equals == nil && m.Contains == "" && m.Matches == "" {
		return "", m.NotContains != ""
	}
	switch {
	case m.Equals != nil:
		if s == *m.Equals {
			return "", true
		}
		return fmt.Sprintf("equals %q, got %q", *m.Equals, s), false
	case m.Contains != "":
		if strings.Contains(s, m.Contains) {
			return "", true
		}
		return fmt.Sprintf("does not contain %q", m.Contains), false
	case m.Matches != "":
		re, err := regexp.Compile(m.Matches)
		if err != nil {
			return fmt.Sprintf("bad regexp %q: %v", m.Matches, err), false
		}
		if re.MatchString(s) {
			return "", true
		}
		return fmt.Sprintf("does not match %q", m.Matches), false
	}
	return "no predicate", false
}

// ── journal trace ───────────────────────────────────────────────────────────

// trace is a digest of a run's journal in the shapes the trajectory assertions
// need, computed once from the flat event list (docs/evals.md §3 mappings).
type trace struct {
	tools      map[string]bool // tool_start names seen
	toolCalls  map[string]int  // tool_start count per name
	advertised map[string]bool // union of llm_request tool_names
	// indexed is the union of llm_request tool_index: the names the deferred
	// mode lists without a schema (adr/deferred-tool-schemas.md §3.2).
	indexed map[string]bool
	// searched is every name a tool_search result returned.
	searched      map[string]bool
	llmCalls      int // llm_request events
	toolTokensMax int // largest llm_request tool_tokens
	promotions    int // tool_promoted events
	// prompts holds each LLM call's input tokens by span: the provider's
	// count, else the builder's estimate.
	prompts     map[string]promptTokens
	systems     []string       // llm_request system prompts
	userTurns   int            // count of user-triggered turn_end events
	byTrigger   map[string]int // turn_start events by trigger ("" counted as "user")
	stalled     bool           // any turn_end.error == "stall"
	gapReported bool           // gap_report tool_start (or supervisor gap)
	subAgents   int            // spawned sub-agents (see subAgents accounting below)
	spills      int            // tool_end events whose output was spilled to the file store
}

type promptTokens struct{ estimate, reported int }

// promptTokens sums every LLM call's input tokens.
func (t *trace) promptTokens() int {
	n := 0
	for _, p := range t.prompts {
		if p.reported > 0 {
			n += p.reported
		} else {
			n += p.estimate
		}
	}
	return n
}

func newTrace(events []memory.SessionEvent) *trace {
	t := &trace{tools: map[string]bool{}, toolCalls: map[string]int{}, advertised: map[string]bool{},
		indexed: map[string]bool{}, searched: map[string]bool{}, prompts: map[string]promptTokens{},
		byTrigger: map[string]int{}}
	turnTrigger := map[int]string{}
	// Sub-agents are counted two ways and reconciled at the end: sub_agent_start
	// progress events (accurate per-child, if journaled) and the tool calls that
	// spawn them (run_agent = 1 child; run_agents = len(tasks)). We take the max
	// so a journal missing either source still yields the right count.
	starts := 0
	fromCalls := 0
	for _, e := range events {
		switch e.Type {
		case "turn_start":
			var p struct {
				Trigger string `json:"trigger"`
			}
			_ = json.Unmarshal(e.Payload, &p)
			turnTrigger[e.Turn] = p.Trigger
			// Counted at the start: a background case's wait can end inside the
			// turn that met it, before the turn's end is journaled.
			if p.Trigger == "" {
				t.byTrigger["user"]++
			} else {
				t.byTrigger[p.Trigger]++
			}
		case "turn_end":
			// Count only user-triggered turns (idle/background turns don't count
			// against a case's turn budget). Absent trigger defaults to user.
			if trig := turnTrigger[e.Turn]; trig == "" || trig == "user" {
				t.userTurns++
			}
			var p struct {
				Error string `json:"error"`
			}
			_ = json.Unmarshal(e.Payload, &p)
			if p.Error == "stall" {
				t.stalled = true
			}
		case "tool_start":
			var p struct {
				Name  string          `json:"name"`
				Input json.RawMessage `json:"input"`
			}
			_ = json.Unmarshal(e.Payload, &p)
			if p.Name == "" {
				continue
			}
			t.tools[p.Name] = true
			t.toolCalls[p.Name]++
			switch p.Name {
			case "gap_report":
				t.gapReported = true
			case "run_agent":
				fromCalls++
			case "run_agents":
				fromCalls += countTasks(p.Input)
			}
		case "tool_end":
			var p struct {
				Name      string `json:"name"`
				Output    string `json:"output"`
				SpillPath string `json:"spill_path"`
			}
			_ = json.Unmarshal(e.Payload, &p)
			if p.SpillPath != "" {
				t.spills++
			}
			if p.Name == "tool_search" {
				var out struct {
					Results []struct {
						Name string `json:"name"`
					} `json:"results"`
				}
				_ = json.Unmarshal([]byte(p.Output), &out)
				for _, r := range out.Results {
					t.searched[r.Name] = true
				}
			}
		case "llm_request":
			var p struct {
				System     string   `json:"system"`
				ToolNames  []string `json:"tool_names"`
				ToolIndex  []string `json:"tool_index"`
				ToolTokens int      `json:"tool_tokens"`
				TokensUsed int      `json:"tokens_used"`
			}
			_ = json.Unmarshal(e.Payload, &p)
			t.llmCalls++
			t.systems = append(t.systems, p.System)
			for _, n := range p.ToolNames {
				t.advertised[n] = true
			}
			for _, n := range p.ToolIndex {
				t.indexed[n] = true
			}
			t.toolTokensMax = max(t.toolTokensMax, p.ToolTokens)
			pt := t.prompts[e.SpanID]
			pt.estimate = p.TokensUsed
			t.prompts[e.SpanID] = pt
		case "llm_response":
			var p struct {
				InputTokens int `json:"input_tokens"`
			}
			_ = json.Unmarshal(e.Payload, &p)
			pt := t.prompts[e.SpanID]
			pt.reported = p.InputTokens
			t.prompts[e.SpanID] = pt
		case "tool_promoted":
			t.promotions++
		case "sub_agent_start":
			starts++
		}
	}
	t.subAgents = starts
	if fromCalls > t.subAgents {
		t.subAgents = fromCalls
	}
	return t
}

// countTasks returns the number of tasks in a run_agents tool input, or 1 when
// the shape is unexpected (a call still spawned at least one child).
func countTasks(input json.RawMessage) int {
	var p struct {
		Tasks []json.RawMessage `json:"tasks"`
	}
	if err := json.Unmarshal(input, &p); err != nil || len(p.Tasks) == 0 {
		return 1
	}
	return len(p.Tasks)
}

func (t *trace) calledTool(name string) bool     { return t.tools[name] }
func (t *trace) toolAdvertised(name string) bool { return t.advertised[name] }

func (t *trace) systemContains(sub string) bool {
	for _, s := range t.systems {
		if strings.Contains(s, sub) {
			return true
		}
	}
	return false
}

// Note: run_agents fans out to multiple sub_agent_start events, so subAgents
// counts children accurately even when a single tool call spawns several. The
// tool-call increment above is a fallback for journals that predate sub-agent
// progress events; when both are present the sub_agent_start events dominate.

// firstSubAgentID returns the agent id of the first sub-agent the session
// spawned, read from its sub_agent_start journal events (payload field sub_id). Error when the session spawned none.
func firstSubAgentID(store *memory.Store, agentID string) (string, error) {
	evs, err := store.SessionEventsByAgent(agentID)
	if err != nil {
		return "", err
	}
	for _, ev := range evs {
		if ev.Type != "sub_agent_start" {
			continue
		}
		var p struct {
			SubAgentID string `json:"sub_id"`
		}
		if err := json.Unmarshal(ev.Payload, &p); err == nil && p.SubAgentID != "" {
			return p.SubAgentID, nil
		}
	}
	return "", fmt.Errorf("session %s spawned no sub-agent", agentID)
}
