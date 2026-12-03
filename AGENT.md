# Nine — working agreement

## Branching & pull requests

**Every change goes on a feature branch with a pull request. Never commit
directly to `main`.**

1. **Branch first:** `git checkout -b <type>/<slug>` — `fix/…`, `feat/…`,
   `chore/…`, `docs/…`. (`git checkout -b` carries any uncommitted work over, so
   it is safe to branch after you have started editing.)
2. **Commit on the branch**, not on `main`.
3. **Push and open a PR:** `git push -u origin HEAD && gh pr create --fill`.
   Work reaches `main` by merging the PR, never by a local commit to `main`.
4. **PR description format:** one sentence summarizing the change, then a
   concise bullet list of what changed and why.
5. **Follow CI until green:** for any PR you publish, watch its checks and fix
   failures (yours or flakes) by pushing to the same branch until every check
   passes — do not report the PR as done while CI is red.

This rule is enforced by convention, not tooling: **never `git commit` while
HEAD is on `main`** — if you are about to, you are on `main`; branch first and
retry there.

### Release tags (the /sync-nine workflow)

This rule includes `/sync-nine`. Run the doc/spec sync and its commit on a
feature branch, then open a PR. A release tag must point at a commit on `main`,
so cut the `vX.Y.Z` tag **after the PR merges**, on the updated `main` — not on
the branch. Do not push branches, open PRs, or push tags beyond what the user
asked for.

## Architecture at a glance

Nine is a **daemon/client** system, which the directory tree does not make
obvious:

- The **CLI** (`internal/cli`) and the **API server** (`internal/api`), which
  serves the web UI (`web/`), are thin clients.
- They talk to a long-running **daemon** (`internal/runtime`) over a
  Unix-socket **wire protocol** (`internal/protocol`, newline-delimited JSON).
- The daemon routes each turn to a per-conversation **`AgentWorker`**, which
  drives the agent loop (`internal/agent`).
- Sub-agent loops spawn as supervised `nine agent-worker` child processes by
  default; `[agents] spawn = "goroutine"` (adr/agent-processes.md) runs each
  in-process — a pure loop with all state through the daemon socket in
  process mode.
- **Persistence** — checkpoints, goals, workflows, the event journal — is
  a single SQLite file (`modernc.org/sqlite`, pure Go) in `internal/memory`.
  Config lives in `internal/config` (+ `nine.toml`; the database path is
  `[memory].path`).

Terms like agent / session / conversation / sub-agent / goal / workflow / role
are overloaded and the distinctions matter; see `docs/glossary.md`.

## Changes that cross layers

Two patterns are easy to half-complete — do the whole checklist:

- **Adding a wire message** touches five places in lockstep: the `Msg`
  fields + constructor + the doc-comment block in `internal/protocol/protocol.go`,
  a client method in `client.go`, the dispatch switch in
  `internal/runtime/daemon.go`, the handler in `handlers.go`, and the
  `spec/contracts/wire-protocol.md` tables. If the wire contract changes
  incompatibly, bump `plugin.ProtocolVersion`.
- **`docs/` and `spec/` are the source of truth.** They hold the precise,
  intended behavior — contracts, invariants, wire formats — and are kept in
  sync with the code via `/sync-nine`, so consult them (`nine docs <topic>`,
  `nine spec <topic>`, or the files) before inferring behavior from the
  implementation, and treat a code/doc mismatch as a bug to reconcile, not a
  doc to quietly follow. They are compiled into the binary
  (`docs/embed.go`, `spec/embed.go`), so `nine help` *is* `docs/usage.md` and
  the binary always matches the docs of its version. A behavior change that
  skips the embedded docs silently drifts — reconcile it via `/sync-nine`
  (see above).

- **`docs/` describes the present; `adr/` records how it got there.** `docs/`
  holds only what is currently true — how Nine works, the architecture, and
  guides — written for users and operators, so it names **components and
  concepts rather than source files and symbols**. Someone should be able to
  read it without opening the code. Design notes, investigation reports,
  implementation plans and reviews live in `adr/`, which is *not* embedded in
  the binary and may cite code freely. When a plan in `adr/` ships, its
  behavior is absorbed into `docs/` and the plan stays put as the record — do
  not leave a finished plan in `docs/` describing the future in present tense.

## Documentation style

**`DOCS_STYLE.md` governs every Markdown file in this repo. Read it before
writing or editing one.** In short: conclusion first, every sentence carries a fact, headings name
their subject, tables for anything with more than one attribute, a `## Limits`
section last, and no superseded content.

## Commit discipline

**Always verify before committing:**
- `go build ./...` — ensures the code compiles
- `go test ./...` — runs all unit tests

A change that does not pass both is not ready to commit.

**Before merging, run `make ci`.** GitHub Actions is disabled for this
repository, so nothing runs these on a push — the local gate is the only gate.

| Command | Mirrors | Covers |
|---|---|---|
| `make ci` | the CI workflow | build, OpenAPI drift + lint, tests, eval gate, lint, Docker image contract tests |
| `make scan` | the Security Scan workflow | Trivy over the filesystem and the runtime image, CRITICAL+HIGH, fixable only |

Both need only a running Docker daemon. golangci-lint and Trivy each run from
a pinned container image, so there is nothing to install and the result does
not depend on the machine — `make lint` used to run whatever was on `PATH`,
and the workflow installed `@latest` at run time, so the two disagreed. `make
lint-host` uses the installed binary when you want a quicker inner loop.

`make ci` runs `ci-test` rather than `test`: `tests/evals/runner` starts a real
in-process daemon per test and deadlocks intermittently, so it is excluded from
the gate exactly as the workflow excluded it. `make test` still runs
everything.

## Sync discipline — docs, spec, eval harness

Three rules used to be enforced by hooks in `.claude/` (now removed); they are
convention now, so follow them explicitly:

1. **Source changes mirror into `docs/` + `spec/` in the same change.** When
   `cmd/`, `internal/`, `plugins/`, `Makefile` or `go.mod` change, establish the
   change set (`git log <latest-tag>..HEAD --stat`, plus the working tree), map
   each real change to the document or contract that describes that surface, and
   edit it — a wire format, method, config field or interface change **MUST**
   touch the matching `spec/contracts/` file too. Pure test-only changes need no
   doc edits. Version bumps follow `docs/versioning.md` (major = breaking,
   minor = additive, patch = fix; tag only after the PR merges on `main`, and
   only when asked).
2. **The eval harness mirrors the daemon assembly.** `cmd/nine/daemon.go` and
   `tests/evals/runner/harness.go` both fill in an `runtime.AssemblyConfig`; a
   new field passed only by production compiles cleanly at the harness call site
   and silently takes the zero value there. `tests/sync/TestAssemblyConfigParity`
   enforces this in CI: a production-only field fails the build unless it is
   mirrored in the harness or listed in that test's `harnessOmissions` with a reason.
   When changing assembly, decide explicitly what the harness passes, then run
   `make eval-replay`.
3. **Branch rule:** see "Branching & pull requests" above — never commit on
   `main`.

## Tests & toolchain

- Go **1.27**. Build with `make build` (`make dev` and `make all` are the same
  thing — nothing ships as its own artifact any more); `make test`, `make lint`,
  `make integration-test`.
- Browser automation is an `[[mcp.server]]`, not a plugin (`docs/browser.md`).
  Its end-to-end test is opt-in and needs `npx` plus an installed browser:
  `NINE_PLAYWRIGHT_TEST=1 go test ./internal/builtins/ -run Playwright`.
- Daemon tests use the harness in `internal/runtime/daemon_test.go`
  (`startDaemon` / `dial` / `seqProvider`) with in-memory stores. Sockets go in
  `/tmp`, not `t.TempDir()`, because macOS caps Unix-socket paths at 104 bytes.
- `TestRegisterPlugin` (`internal/agent`) **was** a known plugin-socket timing
  flake. The amnesty is withdrawn: plugin startup now detects a process that dies
  before listening (instead of waiting out the budget and blaming the socket), and
  the readiness budget is 30s rather than 3s. **Treat a failure there as real.**
