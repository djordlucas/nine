# Configuration

Nine is configured via a single TOML file. Nine looks for the config file in this order:

1. `$NINE_CONFIG` — explicit path via environment variable
2. `./nine.toml` — current working directory
3. `/nine.toml` — Docker bind-mount location (see Docker setup)
4. `~/.nine/nine.toml`

The first file found wins. If none is found, Nine starts with default (zero) values.

**One failure is fatal rather than skipped.** A file declaring a
`schema_version` newer than the binary understands stops the daemon instead of
falling through to the next path — continuing would boot on defaults and
discard every setting you wrote, including an API auth token, while looking
like a clean start. A parse error or a validation error still logs a warning
and moves on. See [Schema version](#schema-version).

There is one `nine.toml` for every deployment. It is written for the native layout
(local Ollama, plugins in `./dist/bin`), and the container overrides the values that
differ — `NINE_LLM_ENDPOINT`, `NINE_PLUGINS_BIN`, `NINE_WORKSPACE_ROOT` — rather than
shipping a second file. The database path needs no override there: it defaults to
`/data/nine.db` whenever the container's `/data` volume is present
([Single-container Nine](../adr/single-container.md)). See [Environment Variables](#environment-variables).

---

## Full reference

```toml
[llm]
# Chat LLM backend to use: "mlx" (the default), "ollama", or "mistral". Leave it
# unset for the default; any other value is refused at startup rather than
# quietly served by a different backend.
provider = "mlx"

# Model name. Examples: mlx-community/Qwen3.5-4B-4bit (mlx), qwen3.5:4b, gemma4:e2b (ollama)
model = "mlx-community/Qwen3.5-4B-4bit"

# Base URL for the provider's API. Empty uses the provider's local default:
# http://localhost:8000/v1 for mlx_lm.server, http://localhost:11434 for Ollama.
endpoint = ""

# Context window size. Passed to Ollama as num_ctx (mlx and mistral ignore it at
# the request), and it also sets the context budget (how many tokens the context
# builder may use per turn) unless context_budget overrides it.
num_ctx = 32768

# Maximum concurrent LLM requests. Keep it at 1 for a single local model, which
# serializes on the GPU anyway; raise it only if you point Nine at an Ollama
# host that can genuinely serve calls in parallel.
max_concurrent = 1

# HTTP timeout for a single model call, in seconds. 0 uses the adapter default
# (300s); a negative value removes the timeout, leaving only turn cancellation.
timeout_seconds = 0

# Most tokens the model may generate in one reply of an agent loop. Unset or 0
# keeps 8192. A reply that reaches the cap ends mid-text, so raise it when the
# model writes long outputs (code, documents) and the provider allows it.
# NINE_LLM_MAX_TOKENS overrides it. This is the output cap, not the context
# window (num_ctx, context_budget).
max_tokens = 8192

# API key for a remote provider (Mistral), sent as a bearer token. Ignored by
# MLX and Ollama. NINE_LLM_API_KEY overrides it, which is how it stays out of
# the file.
api_key = ""

# Stream the model's extended-thinking reasoning to clients as it is produced
# (Ollama only: sends think:true and drops the /no_think suppression, and the
# model must advertise the "thinking" capability; mlx and mistral ignore this).
# Defaults to true; set to false to suppress thinking for lower latency.
thinking = true


[daemon]
# Path to the Unix domain socket.
# The CLI and daemon must agree on this path.
socket_path = "/tmp/nine.sock"

# How long a background task may run before it's considered timed out.
# Defaults to 1800 (30 minutes) when unset or <= 0.
task_timeout_seconds = 1800

# Delete a session — and everything keyed to it — after this many days without
# activity. Unset uses 10; 0 switches automatic deletion off entirely.
#
# This is the one setting in Nine that destroys history rather than bounding it,
# so it is worth being precise about what it will and will not take:
#
#   * Age is from LAST ACTIVITY, not creation. A conversation you have kept for
#     a year and used this morning is never stale.
#   * A session whose id matches an ACTIVE GOAL is never taken — a goal's pursue
#     session is named after its goal, so this is exact.
#   * A session carrying an ACTIVE SESSION PLAN is never taken. That covers
#     standing agents declared below: one that wakes weekly looks abandoned
#     after ten days precisely because it is working.
#
# `nine sessions` marks a protected session "kept", so an old one that is not
# being reaped explains itself. Every deletion is logged with what it removed.
# session_retention_days = 10

# Display name for this Nine instance, sent to clients (replacing the
# literal "nine"). When set, it is authoritative and fixed. When unset, the
# daemon reuses a name it generated on a prior boot (persisted in the store), or
# — on a first boot with none — shows "nine" as a placeholder and asks the LLM
# to coin a short random name asynchronously, persists it, and pushes it live to
# connected clients. If the LLM is unavailable it falls back to a random
# "adjective-noun" name. Once generated, the name stays stable across restarts.
# instance_name = "atlas"

# The dedicated self-reflection session: a Go duration for its cadence, or "off"
# to remove it. Unset ships enabled at 2m — reflection is how Nine maintains its
# own self-model, so it is on by default. A tick finding nothing new in the
# journal since the last reflection runs no turn (docs/processes.md).
#
# Removal is subtractive, not merely "stop creating it": an existing session is
# deactivated on the next boot, so turning reflection off takes effect on a
# machine that has already been running it. The plan row is kept rather than
# deleted, so `nine reflections` still reads its history back from the journal.
# self_reflection = "off"

# Where the daemon reports itself as running, shown to the model in the
# self-model's Environment block. Unset auto-detects: Kubernetes (via
# KUBERNETES_SERVICE_HOST), then Docker (/.dockerenv) and Podman
# (/run/.containerenv), then PID 1's cgroup for anything else, falling back to
# "host". Set this when the sandbox leaves no trace detection can see, or to say
# something more precise than "container" — an operator always knows better than
# the heuristic.
# runtime = "Firecracker microVM"

# Session event journal retention (event-journal.md), applied by a boot-time
# scrub. Keep the last N turns per agent; 0 uses the built-in default, negative
# keeps all turns. event_retention_days additionally drops events older than N
# days (0 = no age limit).
# event_retention_turns = 0
# event_retention_days  = 0

# Link topically-similar sessions out-of-band and surface a related prior session
# on a later turn (event-journal.md). On by default; requires an embedder
# (a no-op when [embeddings] is disabled). Set false to disable.
# related_sessions_index = false

# Run that indexer as a `nine indexer-worker` child process instead of an
# in-daemon subscriber. Off by default; requires related_sessions_index and an
# embedder (adr/agent-processes.md).
# related_sessions_index_process = false

# Run the supervisor's journal consumer as a `nine supervisor-worker` child
# process instead of an in-daemon goroutine; producers still journal
# daemon-side. Off by default (adr/agent-processes.md).
# supervisor_process = false


# Processes (docs/processes.md): everything Nine does between your turns.
# Each [[process]] is reconciled at boot; this file owns its definition and the
# runtime owns whether it is running, so a process you stopped stays stopped and
# a goal the agent finished is never resurrected. Removing a block deletes its
# process at the next boot and keeps its session. Whether a process is live or
# slice follows from its tool. Findings reach `nine notifications`.
#
# A standing agent (docs/predefined-agents.md): pursue, bound to a goal this
# file owns, named after the process.
#
# [[process]]
# name      = "sec-watch"          # stable, operator-chosen; reconciliation keys on it
# tool      = "pursue"
# goal      = "Monitor this repo for security issues; triage new CVEs affecting our deps."
# role      = "monitor"            # default "monitor" (read-only)
# delegates = false                # opt into sub-agent fan-out
# schedule  = "0 9 * * 1-5"        # cron (docs/scheduling.md) …XOR… every = "24h"
# budget    = { turns_per_day = 50 } # lowers [processes] budget; never raises it
#
# A condition: a predicate on a fast clock, piped to the agent's session. It
# runs with no model in the loop; the agent's turn happens only when it returns
# something.
#
# [[process]]
# name      = "cve-scan"
# tool      = "cve_scan"
# every     = "10s"
# report_to = "sec-watch"
#
# An event trigger: a live tool woken by what happens in the journal — here every
# tool that finishes in a conversation. Metadata only unless event_content = true,
# which also delivers tool input and output (docs/processes.md).
#
# [[process]]
# name          = "error-watch"
# tool          = "error_watch"
# on            = ["tool_end"]
# on_filter     = { sessions = "conversations" }   # tool = "<name>", session = "<id>"
# event_content = false
#
# Reflection in the agent's own session, with its history and under its role.
#
# [[process]]
# name    = "sec-watch-reflect"
# tool    = "reflect"
# every   = "1h"
# session = "sec-watch"
#
# A standing tool: a resumable tool on its own cadence, its output to the human
# feed. A cycle runs until the tool returns a result instead of asking to
# continue; changing `args` restarts it.
#
# [[process]]
# name     = "corpus"
# tool     = "corpus_index"         # a loaded tool whose manifest says resumable = true
# every    = "10s"                  # …or schedule = "*/5 * * * *", never both
# args     = { root = "/srv/corpus" }
# enabled  = true                   # false declares it without starting it

# The orchestrator board (docs/board.md): the per-poster cap on open
# (queued+running) tasks. Posts beyond the cap are refused with the reason.
# [board]
# max_queued = 100

[processes]
# Processes running at once, live and slice alike: the one cap on background
# work. It sizes the live pool, apart from tool calls; a goal session or a
# standing tool Nine creates at the cap is recorded and not started.
max_running = 14
# Every process's budget over a rolling day: the model turns its program runs
# and the tokens they spend. A process that spends it is paused, the pause
# reaches `nine notifications`, and it resumes when the day is up. A
# [[process]] block may lower either field, never raise it.
budget = { turns_per_day = 200, tokens_per_day = 2000000 }
# Lineage: no process is triggered by an event, or sent a pipe's report, this
# many processes deep or more; the skip is journaled. 2 lets a process react to
# someone's work and another react to that, and no further.
max_depth = 2
# The database: the SQLite file a live process's session writes through its
# database handler (with database = true) and turns read through sql_query. A file
# of its own, never the store.
# database        = "/data/database.sqlite"   # default: database.sqlite beside the store
database_max_mb   = 100      # refused beyond this size
statement_timeout = "5s"     # one statement's longest run
# Treat the goal [[process]] list as the full desired state: a goal process no
# longer listed is retired and its goal archived at boot. Conversation-created
# goals are never touched.
authoritative = false


[plugins]
# The directory holding plugins that ship as their own binaries. Nine ships none:
# the Go built-in (shell) is compiled into the nine binary and
# started as `nine mcp serve <name>`, so they are not looked up here at all.
# It stays configurable for a plugin of your own that puts its binary here; in
# Docker the path is /opt/nine/bin, which the container sets via
# NINE_PLUGINS_BIN. Operator-supplied plugins use `user_dir` below, not this.
bin = "./dist/bin"
# Plugins that must never start, by name. This is how a capability is withheld —
# most obviously `shell`, which runs arbitrary commands. It applies to built-ins,
# to MCP servers (as `mcp:<name>`), and to user plugins alike, and a disabled
# plugin is reported as `off` by `nine plugins` rather than being silently
# absent. Overridable with NINE_PLUGINS_DISABLED="shell,mcp:github" so a
# container needs no second config.
# disabled = ["shell"]
# Your own plugins, discovered at boot from a sidecar-manifest layout — an
# executable beside a <name>.toml (name + entrypoint). Scanned separately from
# the built-in bin dir and purely additive; unset or absent disables it. A
# non-plugin binary, or one whose tools collide with a loaded plugin, is skipped
# and surfaced — the daemon still starts. See docs/plugins.md and plugins.d/.
# The container overrides this with NINE_PLUGINS_USER_DIR.
# user_dir = "./plugins.d"
# Root for each plugin's scratch/cache directory (docs/plugin-capabilities.md §4).
# Defaults to the OS user cache dir (~/.cache/nine/plugins); the container
# overrides it with NINE_PLUGINS_CACHE_DIR. Must be durable, not /tmp.
# cache_dir = "~/.cache/nine/plugins"
# Long-running jobs: how often the daemon polls a running PLUGIN job (default
# 2s), the per-job lifetime bound (default 3600s), the per-conversation cap on
# outstanding jobs (default 8), and the daemon-wide cap across every conversation
# (default 32).
#
#

# Per-plugin operator config (docs/plugin-capabilities.md §3). The singular
# [plugin.<name>] table (sibling to the plural [plugins] above) configures one
# plugin. [plugin.<name>.settings] is a schema-less bag of environment variables
# passed through verbatim at spawn — so a plugin Nine was not built to know about
# (a weather plugin needing an API key) can be configured without a rebuild. Keys
# are used as env-var names; values are TOML scalars. persist_cache keeps the
# plugin's cache dir across restarts (default false).
# [plugin.weather]
# persist_cache = false
# [plugin.weather.settings]
# WEATHER_API_KEY = "sk-…"
# UNITS = "metric"
# [plugin.files.settings]
# NINE_WORKSPACE = "/srv/data"   # override a built-in default


# MCP servers. Each entry becomes one plugin (`mcp:<name>`) with its tools
# prefixed by the server name, so two servers cannot collide. Disable one with
# [plugins] disabled = ["mcp:github"].
# [[mcp.server]]
# name    = "github"
# command = "npx"
# args    = ["-y", "@modelcontextprotocol/server-github"]
# [mcp.server.env]
# GITHUB_PERSONAL_ACCESS_TOKEN = "ghp_..."
#
# A hosted server is reached by url instead of being spawned (MCP streamable
# HTTP). Use headers for auth; env applies only to a spawned command.
# [[mcp.server]]
# name = "hosted"
# url  = "https://mcp.example.com/rpc"
# [mcp.server.headers]
# Authorization = "Bearer ..."

[memory]
# SQLite database file. It holds all persistent state: conversations, goals, KV
# memory, file cache (full-text searchable via FTS5), vectors, skills, and the
# session event journal. (Built-in skills are embedded in the binary and seeded
# into the skills table on boot — there is no skills dir.) The file and its parent
# directory are created on first run; the daemon fails fast if it cannot be opened.
# Defaults to /data/nine.db when the container's /data volume is present, else
# ~/.nine/nine.db. Overridable with the NINE_DB_PATH environment variable.
# path = "~/.nine/nine.db"

# Memory surfacing: mirror every memory_set into a shared vector pool and, on
# later turns, inject the stored memories most relevant to the current query as
# advisory enrichment (the same small, drop-when-tight band as related-session
# surfacing). On by default; requires an embedder (no-op when embeddings are
# disabled). Set false to disable both the indexing and the surfacing.
# surface_memories = false


[embeddings]
# Embeddings backend.
# Options:
#   ollama   — use a locally-running Ollama model (good quality, requires VRAM)
#   keyword  — built-in feature-hashing embedder (no model, no network)
#   none     — disable tool ranking entirely (all tools included every turn)
# Leave empty ("") to fall back to "keyword" — this is the default.
provider = ""

# Embedding model name (ollama): nomic-embed-text, mxbai-embed-large
model = "nomic-embed-text"

# Endpoint for the embeddings API. Only used when provider = "ollama"; empty
# uses Ollama's local default. In Docker: http://host.docker.internal:11434
endpoint = ""

api_key = ""


[workspace]
# The one directory Nine writes agent files into: the built-in file tools are
# confined to it and `shell` runs here. Optional; the container overrides it to
# the mounted volume at /data/workspace (NINE_WORKSPACE_ROOT).
# root = "./workspace"

# Deleted and overwritten files move to .nine/trash/ inside the workspace
# rather than being destroyed, so a mistake in an unsupervised session can be
# undone (trash_list, restore_file). The trash sits on the operator's disk, so
# it is bounded by both age and size; the sweep runs hourly, oldest entry first.
#
# trash_retention_days — days a trashed file is kept. Unset uses 7. A negative
# value disables the age sweep, leaving trash_max_bytes as the only bound.
# trash_retention_days = 7
#
# trash_max_bytes — total trash size, oldest entry removed first. An age bound
# alone is not enough: a week of large deletions can outgrow a volume before
# anything expires. Unset uses 1 GiB.
# trash_max_bytes = 1073741824

# Files in the workspace are full-text searchable, including ones Nine never
# wrote — a bind mount that arrived full, a git pull, a file dropped in. A
# background scan keeps the index in step with the directory, and a search
# refreshes the subtree it is about to look at.
#
# scan_interval_seconds — how often the workspace is rescanned for files
# changed outside Nine. Unset uses 60.
# scan_interval_seconds = 60
#
# index_max_file_bytes — largest file whose text is indexed. The bound is about
# churn, not storage: FTS5 rewrites a document's whole posting list when it
# changes, so a large file that grows costs its full size in tokenization on
# every scan that sees it. Larger files still list, and are searched when named
# directly. Unset uses 8 MiB.
# index_max_file_bytes = 8388608
#
# index_max_files — files examined in one scan. A scan that stops here says so
# in search results. Unset uses 50000.
# index_max_files = 50000

[skills]
# Directory holding your own skills and roles, seeded on every boot alongside
# the built-ins (docs/skills.md). Layout mirrors the built-ins: *.md at the top
# level, role skills under roles/. The directory is the source of truth — edit
# a file and restart to update it, delete it to remove it. Discovery is
# boot-only; there is no watcher. Invalid files are skipped with a logged
# reason and the daemon still starts; check them with `nine skills validate`.
# Unset or missing disables user skills entirely.
# user_dir = "./skills.d"

[bootstrap]
# A self-model seeded on first boot (docs/personalities.md). Each section of the
# named TOML file becomes one `self/<section>` KV entry holding its fields, and
# self/identity, self/persona and self/capabilities are read into every turn.
#
# Unset is the default: an instance nobody packaged gets Nine's generic
# self-description. The file is read once per database — a sentinel records that
# it ran — so an instance that has revised its own self-model is not reset to the
# packaged text on restart. NINE_BOOTSTRAP_SELF_MODEL overrides the path.
#
# A missing file warns and boots with the defaults; a malformed one stops the
# boot, because an instance whose identity is quietly wrong is worse than one
# that does not start.
# self_model_path = "/etc/nine/self-model.toml"
#
# Genesis (docs/processes.md): on the first boot of the store, this document
# becomes the instance's first processes. Suspended with the model-authored tool
# tier it wrote through (adr/modular_nine.md 9.10): a configured genesis is
# reported and skipped until that refactor lands.
# genesis       = "/etc/nine/genesis.md"
# genesis_turns = 8


[roles]
# Worker-role resolution for delegation (docs/roles.md).
#
# default_leaf — the role a delegation gets when it names none. Default
# "executor", which is the narrow one: a delegation that did not ask for reach
# should not receive it.
default_leaf = "executor"
#
# max_delegation_depth — how many levels of delegation may nest. Default 2,
# decremented on every spawn; at zero a sub-agent has no delegation tool at all,
# which is what stops a loop from spawning itself forever.
max_delegation_depth = 2


[agents]
# How a sub-agent loop is spawned: "process" (the default; one
# `nine agent-worker` child OS process per run, supervised by the daemon),
# "goroutine" — the loop runs in-process in the daemon (adr/agent-processes.md) —
# or "wasm": the loop runs as a Wasm module inside the wasm-runner child, a
# separate cgo binary (wasmtime) spawned next to `nine` (adr/wasm-agents.md).
# NINE_AGENTS_SPAWN overrides this; NINE_WASM_RUNNER=off withholds the runner
# and "wasm" falls back to "process". The runner binary and agent module are
# resolved as NINE_WASM_RUNNER_BIN / NINE_WASM_AGENT_MODULE, else
# nine-wasm-runner / agent-wasip1.wasm next to the nine binary; build them with
# `make build-wasm` and the wasmrunner module.
# A worker child is a pure loop: it opens no database and reaches memory, board,
# events and the LLM only through the daemon's socket and REST API, so the
# daemon stays the single store owner. At boot the daemon reaps orphaned
# workers and requeues board tasks they had claimed.
spawn = "process"

# Caps each agent-worker child's address space (RLIMIT_AS), in MiB. 0 (the
# default) sets no cap. Only meaningful with spawn = "process".
# max_memory_mb = 0


[hitl]
# Human-in-the-loop (docs/hitl.md). Interactive conversations only.
#
# timeout_seconds — how long a question waits for an answer before it fails the
# call and lets the model move on. Default 300 (5 min).
timeout_seconds = 300
#
# require_approval — tools that need an explicit "yes" before each call. The
# prompt is tool-aware (shell shows its command, write_file its path). A refusal
# fails that call as a normal tool error and is not retried.
require_approval = []
#
# gate_sub_agents — whether those gates also cover sub-agents spawned by an
# interactive conversation. Default true: without it, delegating a gated tool
# to a sub-agent runs it unprompted, which makes require_approval trivially
# bypassable. The prompt appears on the conversation's own stream, attributed to
# the sub-agent. Sub-agents never get ask_human either way, and a non-interactive
# session's sub-agents are never gated — no human is attached to ask.
gate_sub_agents = true

[notifications]
# Outbound sinks for the human-facing feed (`nine notifications`) — "watch
# this and tell me" beyond the CLI. Empty (the default) means feed-only.
# Every sink gets every feed entry as it is posted; delivery is at-least-once
# (a daemon crash between send and cursor advance can duplicate one).
#
# Webhook: the entry is POSTed as JSON {"id", "agent_id", "message"}.
#   [[notifications.sink]]
#   type = "webhook"
#   url  = "https://hooks.example.com/nine"
#
# ntfy: the message is POSTed to <url>/<topic> (ntfy.sh or self-hosted).
#   [[notifications.sink]]
#   type  = "ntfy"
#   url   = "https://ntfy.sh"
#   topic = "nine-alerts"
#   title = "Nine"            # optional; default "nine"
#
# Email over SMTP (port 465 = implicit TLS, otherwise plain + STARTTLS;
# username/password are optional AUTH):
#   [[notifications.sink]]
#   type       = "email"
#   smtp_host  = "smtp.example.com"
#   smtp_port  = 587
#   from       = "nine@localhost"
#   to         = ["ops@example.com"]
#   title      = "Nine"       # optional subject prefix

[api]
# HTTP API over the daemon's Unix socket (docs/api.md has the endpoint surface).
# Off by default; when off, `nine api serve` still works but the daemon does not
# start the server automatically.
enabled = false
#
# port — HTTP listen port. Unset uses 8080.
port = 8080
#
# host — bind address. Unset uses "localhost" (IPv4 loopback only). Use
# "0.0.0.0" to listen on all interfaces.
host = "localhost"
#
# auth_token — bearer token required on every request
# (`Authorization: Bearer <token>`). Empty disables authentication. Also
# settable via --auth-token or NINE_API_AUTH_TOKEN. Nine warns at startup if
# host is non-loopback and this is empty: the API can start conversations, and
# a conversation can run shell commands.
auth_token = ""
#
# timeout_seconds — per-request timeout. Unset uses 30. A longer request
# returns 504.
timeout_seconds = 30
#
# max_connections — concurrent connection ceiling. Unset uses 100.
max_connections = 100
#
# cors_origins — allowed CORS origins. Unset allows all; narrow it in
# production.
cors_origins = ["*"]
#
# trusted_proxies — reverse proxies whose X-Forwarded-For and X-Real-IP headers
# the API believes, as bare IPs or CIDR blocks. Empty — the default — ignores
# both headers and keys rate limiting off the transport peer. Both headers are
# attacker-controlled on any request that did not pass through a proxy you run,
# so trusting them unconditionally lets a client mint a fresh rate-limit bucket
# per request. Set this only for proxies actually in front of the API.
trusted_proxies = []
#
# ui — serve the web UI at / beside the API (docs/web-ui.md). Unset serves it;
# false serves the API alone. Also settable via NINE_API_UI. The UI signs in
# with auth_token and is exactly as open as the API.
ui = true

[api.rate_limit]
# Rate limiting is applied before authentication, so an unauthenticated flood is
# bounded too.
enabled             = true
requests_per_minute = 60    # unset uses 60
burst_size          = 10    # short bursts above the limit; unset uses 10
# excluded_paths — paths exempt from rate limiting. Unset uses the two probes.
excluded_paths = ["/api/v1/health", "/api/v1/status"]

[api.tls]
# HTTPS. Off by default, which is correct for a loopback bind behind a proxy
# that terminates TLS itself.
enabled   = false
cert_path = ""
key_path  = ""

[planning]
# Plan-before-execute policy (../adr/thinking-and-planning.md). The web UI's Plan
# control changes a session's mode live, for that session only.
#
# plan_mode — how the agent reasons before acting:
#   off        no native thinking and no request-analysis pass
#   plan-only  (default) reason on the first inner call, then execute
#   always     request native thinking on every inner call
plan_mode = "plan-only"
#
# plan_approval — interactive checkpoint before a plan executes (analysis-pass
# branch only; interactive sessions only):
#   off        never prompt
#   on         always prompt
#   on-risky   (default) prompt only when the plan intends a tool listed in
#              [hitl].require_approval — one source of truth, no second list
plan_approval = "on-risky"

[context]
# tool_exposition — how tools reach the model (docs/tool-selection.md):
#   ranked    (default) the always-included tools and up to 20 ranked others,
#             each with its full schema
#   deferred  a resident set of the most-used tools with schemas; every other
#             tool listed by name in a "More tools" section of the system
#             prompt, loaded with tool_search or called directly
#   hybrid    deferred, plus the few listed tools that rank best against the
#             turn's request, with their schemas
tool_exposition = "ranked"
#
# resident_tools — tools a deferred session keeps resident besides the built-in
# set, by name. Plugin and MCP tool names are allowed.
resident_tools = []
#
# promoted_budget — estimated tokens of tool schemas a deferred session keeps
# loaded. Past it, the tool called least recently returns to the index before
# the next turn. Default 1500.
promoted_budget = 1500
#
# hybrid_picks — how many listed tools a hybrid session also advertises with
# their schemas, ranked best against the turn's request. Needs an embedder;
# ignored unless tool_exposition is "hybrid". Default 3.
hybrid_picks = 3
#
# tool_top_n — how many tools a ranked session advertises with their schemas
# besides the pinned ones, ranked best against the turn's request. Ignored
# unless tool_exposition is "ranked". Default 20.
tool_top_n = 20

[tools]
# max_output_tokens — the per-result tool output cap (docs/tool-output.md).
# A result larger than this is written whole to the memory file store under
# spill/<agent-id>/ and replaced in context by a short preview naming the path,
# which the agent can read back with read_file(offset, limit) or search with
# file_search_text(query, path). Nothing is discarded, so raising this is rarely
# necessary — do it only when models should routinely see more of a large result
# inline. Default 2048 (~8192 characters).
#
max_output_tokens = 2048

# ── Sandboxed tools ──────────────────────────────────────────────────────────
# The toolvm-era keys are refused at load, not ignored: [tools] enabled/user_dir/
# timeout/max_ops/memory_mb/max_concurrent, [tools] job_min_delay_ms/job_workers
# (moved to [plugins]), [tools.agent], and [[tool.<name>]] all fail with a message
# naming the replacement (adr/modular_nine.md 9.10). schema_version is 3.
```

---

## LLM providers

**`mlx` (the default), `ollama`, and `mistral` are the chat providers.** Any
other `provider` value is refused at startup, after environment overrides are
applied: naming a backend wrong is a mistake rather than a preference, and
serving a different model than the one asked for is the worst available
outcome, since the daemon boots and the answers simply come from somewhere
else.

### MLX (default)

```toml
[llm]
provider       = "mlx"
model          = "mlx-community/Qwen3.5-4B-4bit"  # an mlx-community HF repo, or a local path
endpoint       = ""              # empty uses mlx_lm.server's http://localhost:8000/v1
max_concurrent = 1
```

MLX runs models on Apple silicon through
[`mlx_lm.server`](https://github.com/ml-explore/mlx-lm), which serves an
OpenAI-compatible API. Start the server with the model before starting Nine:

```bash
python -m mlx_lm.server --model mlx-community/Qwen3.5-4B-4bit
```

`num_ctx`, `thinking`, and `api_key` are Ollama's/Mistral's and are ignored
here; `timeout_seconds` applies. `mlx` does not stream extended-thinking
traces, so `[llm].thinking` has no effect with it.

### Ollama

```toml
[llm]
provider       = "ollama"
model          = "qwen3.5:4b"
endpoint       = ""              # empty uses Ollama's local default
num_ctx        = 32768
max_concurrent = 1
```

Ollama must be running before starting Nine. Pull the model first, and set
`provider = "ollama"` (the container's `up` target does this for you):

```bash
ollama pull qwen3.5:4b
```

`timeout_seconds` bounds a single model call. It defaults to 300s, which is
generous enough for a large model on CPU; set a negative value to remove the
bound entirely and rely on turn cancellation alone. Which models actually drive
the agent loop well is recorded in [Model compatibility](model-compatibility.md).

### Mistral

```toml
[llm]
provider = "mistral"
model    = "mistral-small-latest" # whatever the endpoint serves; this is the default
endpoint = ""                      # empty uses https://api.mistral.ai/v1
api_key  = ""                      # or NINE_LLM_API_KEY
max_tokens = 16384                 # hosted models write long replies; the default is 8192
```

`api_key` is sent as a bearer token. `num_ctx` and `thinking` are Ollama's and
are ignored here; `timeout_seconds` applies to all providers. The endpoint is
OpenAI-compatible, so an internal gateway speaking that API can be named here
instead.

Everything else about a turn is unchanged. A remote provider does change what
leaves the machine, which is the trade the operator is making.

---

## Embeddings

Embeddings power two features:

1. **Semantic tool selection** — Only the most relevant tools are included in each LLM turn, preserving context budget.
2. **Memory surfacing** — each `memory_set` is embedded so a later turn can pull back the memories relevant to it.

The default (`keyword`) uses a built-in feature-hashing embedder that requires no model and no network access. Switch to `ollama` for higher quality ranking.

### Built-in keyword embedder (default)

```toml
[embeddings]
provider = ""   # or "keyword" — both select the built-in embedder
```

No configuration needed. Suitable for most deployments.

### Using Ollama for embeddings

```toml
[embeddings]
provider = "ollama"
model    = "nomic-embed-text"
endpoint = ""   # empty uses Ollama's local default
```

Pull the model on the host:

```bash
ollama pull nomic-embed-text
```

---

## Environment variables

Environment variables take priority over `nine.toml` values.

| Variable | Description |
|----------|-------------|
| `NINE_CONFIG` | Explicit path to `nine.toml` (skips the default search order) |
| `NINE_LLM_PROVIDER` | Override `llm.provider`. Naming a provider other than the file's drops the file's `endpoint` and `model`, which belong to its provider: the new one's defaults apply unless `NINE_LLM_ENDPOINT` and `NINE_LLM_MODEL` name others |
| `NINE_LLM_MODEL` | Override `llm.model` |
| `NINE_LLM_ENDPOINT` | Override `llm.endpoint` |
| `NINE_LLM_API_KEY` | Override `llm.api_key` — the bearer token for a remote provider |
| `NINE_LLM_MAX_TOKENS` | Override `llm.max_tokens` — the cap on one reply's generated tokens; ignored unless a positive integer |
| `NINE_BOOTSTRAP_SELF_MODEL` | Override `bootstrap.self_model_path` — the self-model seeded on first boot |
| `NINE_BOOTSTRAP_GENESIS` | Override `bootstrap.genesis` — the document genesis turns into processes on first boot |
| `NINE_EMBED_PROVIDER` | Override `embeddings.provider` |
| `NINE_DB_PATH` | Override `memory.path` |
| `NINE_PLUGINS_BIN` | Override `plugins.bin` |
| `NINE_PLUGINS_USER_DIR` | Override `plugins.user_dir` |
| `NINE_PLUGINS_CACHE_DIR` | Override `plugins.cache_dir` (the plugin cache-dir root) |
| `NINE_PLUGINS_DISABLED` | Override `plugins.disabled` — comma-separated plugin names that must never start, e.g. `shell,mcp:github`. Replaces the file's list rather than adding to it. |
| `NINE_WORKSPACE_ROOT` | Override `workspace.root` |
| `NINE_SKILLS_USER_DIR` | Override `skills.user_dir` |
| `SEARCH_PROVIDER` | `web_search` backend: `brave` or `serpapi`. Unset uses DuckDuckGo, which needs no key. |
| `SEARCH_API_KEY` | API key for the chosen `SEARCH_PROVIDER` |
| `NINE_SHELL_UNSAFE` | Set to `1` to bypass the `shell` tool's destructive-command checks (recursive deletion, disk formatting, `sudo`, force-push) |
| `NINE_LOG_LEVEL` | Logging verbosity: `debug`, `info`, `warn`, `error` |
| `NINE_LOG_FORMAT` | Log format: `text` (default) or `json` |
| `NINE_LOG_FILE` | Set to `off` to disable file logging (logs go to stderr only) |

The HTTP API has its own `NINE_API_*` overrides, listed in [API](api.md).

The daemon logs to `nine.log` beside the binary, falling back to stderr when that
file cannot be opened (an installed binary in a read-only directory) as well as
when `NINE_LOG_FILE=off` asks for it — which is what the container image sets, so
`docker logs` carries everything. The API server always logs to stderr. A client
command such as `nine status` logs only warnings, to stderr, and never writes
the file, so the container's health check adds nothing to the log.

A daemon auto-started by a client (`EnsureDaemon`) never inherits the caller's
stdout/stderr, so its log never mixes into a command's output. Run `nine daemon` yourself to watch a daemon's
output live.

These are how one `nine.toml` serves every deployment. The Makefile's `up`/`up-hot`
targets set `NINE_PLUGINS_BIN` and `NINE_WORKSPACE_ROOT` to point the container at
its own layout (the database path needs no override — it defaults to `/data/nine.db`
when that volume is present), and the `NINE_LLM_*` knobs — passed
through by those same targets — let you switch models without editing the file:

```bash
NINE_LLM_MODEL=llama3.2 make up
```

---

## Changing configuration

Configuration is owned by the operator, not the agent: Nine cannot modify `nine.toml`
at runtime. To change a setting, edit the file and restart the daemon so it re-reads
the config on startup. (`NINE_LLM_*` environment variables let you override the LLM
provider/model/endpoint at launch without editing the file — convenient in Docker.)

---

## Schema version

```toml
schema_version = 4
```

An optional top-level integer naming the **shape of the file**, not the version
of Nine that wrote it (current: 4). Omit it and it means 1 — every config written before the
field existed is a schema-1 file.

| Value | Behavior |
|---|---|
| absent | Treated as 1 |
| ≤ the binary's current schema | Loaded, migrating forward in memory |
| > the binary's current schema | Refused; the daemon does not start |

Nine never rewrites `nine.toml`. Migration reads an older shape into the
current one at load; the file on disk stays exactly as you wrote it.

| Schema | Changed |
|---|---|
| 2 | `[[process]]` and `[processes]` replace `[[agent]]`, `[[agent.routine]]`, `when = { … }`, `[[standing_tool]]` and `[daemon] standing_agents_authoritative`; `[processes] max_running` replaces `[daemon] max_goal_sessions` and `[tools.agent] max_standing`; `[tools.agent] allow_processes` replaces `allow_standing`. A schema-1 file that uses none of them loads unchanged; one that does is refused, naming the `[[process]]` form ([processes.md](processes.md)). |
| 3 | The toolvm is removed (adr/modular_nine.md 9.10): `[tools]` keeps only `max_output_tokens`; `[tools] enabled/user_dir/timeout/max_ops/memory_mb/max_concurrent`, `[tools.agent]`, and `[[tool.<name>]]` are refused, naming the replacement; `[tools] job_min_delay_ms/job_workers` moved to `[plugins]`. A schema-2 file with none of the retired keys loads unchanged; one that has one is refused. |
| 4 | `[board] max_queued` added (adr/orchestrator-board.md §2.4): the per-poster cap on open board tasks, default 100. Optional — a schema-3 file without it loads unchanged. |

### Keys nothing reads

A key Nine does not recognise is reported at load rather than ignored:

```
WARN config keys were not recognised and had no effect; check for a typo
     path=nine.toml keys="llm.provdier"
```

The setting still has no effect — that part has not changed — but a typo now
says so instead of leaving you to wonder why a value did not apply.

---

## Limits

| Limit | Detail |
|-------|--------|
| No runtime reload | Nine cannot modify `nine.toml`, and nothing re-reads it while the daemon runs. Every change needs a restart — including a capability grant, since `nine tools reload` and `nine plugins reload` re-scan their directories against the config read at boot. |
| Environment overrides are a fixed set | Only the documented `NINE_*` variables override the file. |
| MLX, Ollama and Mistral only | An unrecognized `[llm].provider` is refused at startup rather than falling back. |
| Unknown keys warn rather than fail | A key nothing reads is logged at load, naming the key. It does not stop the boot: a key from a newer Nine is worth reporting, not worth refusing an otherwise usable file over. |
