# Nine — working agreement

> ninev2 port of the Go repo's `AGENT.md`. Rules carry over unchanged;
> paths and commands are the TypeScript/Node.js equivalents.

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

## Architecture at a glance

Nine is a **daemon/client** system, which the directory tree does not make
obvious:

- The **CLI** (`src/cli`) and the **API server** (`src/api`), which serves the
  web UI (`web2/`), are thin clients.
- They talk to a long-running **daemon** (`src/runtime`) over a Unix-socket
  **wire protocol** (`src/protocol`, newline-delimited JSON).
- The daemon routes each turn to a per-conversation **`AgentWorker`**, which
  drives the agent loop (`src/agent`).
- Sub-agent loops spawn as supervised `nine agent-worker` child processes by
  default; `[agents] spawn = "goroutine"` (adr/agent-processes.md) runs each
  in-process — a pure loop with all state through the daemon socket in
  process mode.
- **Persistence** — checkpoints, goals, workflows, the event journal — is
  a single SQLite file (`better-sqlite3`) in `src/memory`. Config lives in
  `src/config` (+ `nine.toml`; the database path is `[memory].path`).

Terms like agent / session / conversation / sub-agent / goal / workflow / role
are overloaded and the distinctions matter; see `docs/glossary.md`.

## Changes that cross layers

Two patterns are easy to half-complete — do the whole checklist:

- **Adding a wire message** touches five places in lockstep: the `Msg` fields
  + constructor + the doc-comment block in `src/protocol/types.ts` /
  `src/protocol/messages.ts`, a client method in `src/protocol/client.ts`,
  the dispatch switch in `src/runtime/daemon.ts`, the handler in
  `src/runtime/handlers_*.ts`, and the `spec/contracts/wire-protocol.md`
  tables. If the wire contract changes incompatibly, bump
  `plugin.ProtocolVersion`.
- **`docs/` and `spec/` are the source of truth.** They hold the precise,
  intended behavior — contracts, invariants, wire formats — so consult them
  (`nine docs <topic>`, `nine spec <topic>`, or the files) before inferring
  behavior from the implementation, and treat a code/doc mismatch as a bug to
  reconcile, not a doc to quietly follow. They are read by the daemon from the
  workspace (`src/embed`), so `nine help` *is* `docs/usage.md` and the running
  daemon always matches the docs of its checkout.

- **`docs/` describes the present; `adr/` records how it got there.** `docs/`
  holds only what is currently true, written for users and operators, so it
  names **components and concepts rather than source files and symbols**.
  Design notes, investigation reports, implementation plans and reviews live
  in `adr/`, which the daemon does not embed and which may cite code freely.
  When a plan in `adr/` ships, its behavior is absorbed into `docs/` and the
  plan stays put as the record.

## Documentation style

**`DOCS_STYLE.md` governs every Markdown file in this repo. Read it before
writing or editing one.** In short: conclusion first, every sentence carries a
fact, headings name their subject, tables for anything with more than one
attribute, a `## Limits` section last, and no superseded content.

## Commit discipline

**Always verify before committing:**
- `npm run build` — ensures the code compiles (`tsc` + asset copy)
- `npm test` — runs all unit tests (vitest)

A change that does not pass both is not ready to commit.

**Porting rule:** this repo is a faithful TypeScript/Node.js port of the Go
project (`nine-v1`, READ-ONLY — never modify it; read it as the spec). See
`CONVENTIONS.md`. Do not add features, do not redesign; port behavior 1:1.
One Go file → one TS file where practical.

## Sync discipline — docs, spec, eval harness

1. **Source changes mirror into `docs/` + `spec/` in the same change.** When
   `src/cmd/`, `src/`, `plugins/`, `Makefile` or `package.json` change, map
   each real change to the document or contract that describes that surface,
   and edit it — a wire format, method, config field or interface change
   **MUST** touch the matching `spec/contracts/` file too. Pure test-only
   changes need no doc edits. Version bumps follow `docs/versioning.md`
   (major = breaking, minor = additive, patch = fix; tag only after the PR
   merges on `main`, and only when asked).
2. **The eval harness mirrors the daemon assembly.** The daemon assembly and
   `tests/evals/runner` both fill in the same assembly shape; a new field
   passed only by production compiles cleanly at the harness call site and
   silently takes the zero value there. When changing assembly, decide
   explicitly what the harness passes, then run `make eval-replay`.
3. **Branch rule:** see "Branching & pull requests" above — never commit on
   `main`.

## Tests & toolchain

- Node **≥22** (ESM, `"type": "module"`; relative imports must end in `.js`).
  Build with `make build`; `make test` runs vitest, `make typecheck` is
  `tsc --noEmit`.
- Browser automation is an `[[mcp.server]]`, not a plugin (`docs/browser.md`).
- Daemon tests use in-memory stores; sockets go in `/tmp`, not a temp dir,
  because macOS caps Unix-socket paths at 104 bytes.
- `tests/evals/runner` spins up a real in-process daemon per test and can be
  slow under load; `make eval-replay` runs the infra-free eval gate.
