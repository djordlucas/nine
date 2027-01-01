# HTTP API

Nine's HTTP API provides REST access to the daemon's functionality with feature parity to the CLI. It runs as the container's entrypoint process, starts the daemon on its socket if it is not running, and communicates with it over the same Unix socket as the CLI.

The formal contract is in [`spec/contracts/api.md`](../spec/contracts/api.md). This doc covers how to use the API and where the OpenAPI spec lives.

---

## Running the API server

### In Docker (default)

The API server starts automatically alongside the daemon in the container. Port 8080 is published to the host by `make up`:

```bash
make up        # runtime image, port 8080 published

```

The API is then available at `http://localhost:8080`.

### Manually

```bash
nine api serve [--port 8080] [--host 0.0.0.0] [--auth-token secret]
```

The server connects to the daemon's Unix socket (`/tmp/nine.sock` by default). If the socket is not yet available, the API server waits for it to appear before accepting requests.

Other CLI commands:

```bash
nine api status   # check if the API server is running
nine api stop      # stop the API server
```

---

## OpenAPI document

`src/api/openapi.yaml` is an OpenAPI 3.1 document and the source of truth
for this API. `src/api/apigen/` — the request/response models and the
server interface — is generated from it, so a handler that disagrees with the
document fails to compile rather than silently serving a different shape.

This inverts the previous arrangement, where the document was generated from
swag annotations on the handlers and could only ever describe whatever the code
already did.

### Regenerating

```bash
# The API models are generated from the spec:
#   see src/api/apigen and the repo's generation script
make openapi-check  # fail if the committed output is stale (runs in CI)
make openapi-lint   # lint the document, failing on warnings (runs in CI)
```

`src/api/.vacuum.yaml` holds the lint ruleset, including the rules this API
contradicts on purpose — snake_case properties, action paths such as
`/plugins/reload`, and the fields that are deliberately arbitrary JSON.

The generator lives in `tools/`, its own Go module, so its dependencies stay
out of nine's graph and out of `vendor/`.

### Request validation

Incoming requests are validated against the document before a handler runs
(`src/api/validate.ts`): required body fields, declared types, and the page
bounds `limit` and `offset` carry. A failure is a `400` in the standard error
shape.

Two things stay outside it:

- **Authentication.** nine's bearer token is optional and the document declares
  operations secured unconditionally, so auth is left to the middleware, which
  knows whether a token is configured.
- **The document routes.** `/api/v1/openapi*` are not operations the document
  declares, so validation is scoped to the generated routes.

If the embedded document cannot be loaded, validation is skipped and logged
rather than refusing to start — it is parsed by the generator at build time, so
that cannot happen in a built binary, and the handlers' own checks still run.

### Reading it at runtime

| URL | What |
|-----|------|
| `http://localhost:8080/api/v1/openapi.yaml` | The document, as committed |
| `http://localhost:8080/api/v1/openapi.json` | The same document as JSON |
| `http://localhost:8080/api/v1/openapi/` | Browsable reference (Scalar) |

The document is embedded in the binary, so the two file routes need no network.
The browser page loads its renderer from a CDN and does.

The path is `/api/v1/openapi` rather than `/api/v1/docs`, which is already the
documentation-topic endpoint.

---

## Authentication

Authentication is optional. When `auth_token` is configured (via `--auth-token` flag, `NINE_API_AUTH_TOKEN` env var, or `auth_token` in `nine.toml`'s `[api]` section), all requests must include:

```
Authorization: Bearer <token>
```

Without a configured token, the API is open — and that is the default in **both**
published images, which run `nine api serve --host 0.0.0.0`. The API can start
conversations, and a conversation can run shell commands, so an unauthenticated
listener on a routable address is a remote shell.

Nine logs a warning at startup when it binds a non-loopback address with no
token. Either set a token, or publish the port to loopback only:

```bash
docker run -e NINE_API_AUTH_TOKEN=… -p 8080:8080 …   # authenticated
docker run -p 127.0.0.1:8080:8080 …                  # local only
```

### Browser sessions

A browser cannot put an `Authorization` header on a WebSocket, so the
[web UI](web-ui.md) exchanges the token once for a session cookie, which the API
accepts wherever it accepts the bearer header.

| Operation | Does |
|---|---|
| `GET /api/v1/auth/session` | `{auth_required, authenticated, csrf_token?}`; open, so a page can learn whether to ask for the token |
| `POST /api/v1/auth/session` `{"token": "…"}` | Sets `nine_session` (HttpOnly, `SameSite=Strict`, `Secure` over HTTPS) and returns the CSRF token; `401` for a wrong token. With no token configured it sets no cookie. |
| `DELETE /api/v1/auth/session` | Ends the session and expires the cookie |

A request authenticated by the cookie, rather than the bearer header, meets two
more rules:

| Request | Must |
|---|---|
| `POST`, `PUT`, `DELETE` | come from this server's origin (`Origin` matches `Host`) and carry `X-Nine-CSRF: <csrf_token>` |
| WebSocket handshake | come from this server's origin |

A refusal is `403 forbidden`. Sessions are held in the API server's memory: they
expire after 7 days unused and end when it restarts. Bearer callers are
unaffected.

---

## Base URL and versioning

All endpoints are under `/api/v1`. Content type is `application/json` for both requests and responses.

---

## Key endpoints

### Health and status

```
GET /api/v1/health    — API server health (daemon connectivity, uptime, version)
GET /api/v1/status    — Daemon status (sessions, plugins, tools, memory, max_running, provider, model)
GET /api/v1/config    — The configuration in force, as TOML, credentials hidden
GET /api/v1/self-model — The self/ keys every turn's self-model block carries
GET /api/v1/memory    — Every key of the key-value memory, with its size
GET /api/v1/memory/value?key=… — One memory key with its value
```

### Conversations

```
POST   /api/v1/conversations                    — Create a conversation   — body takes `role` (the agent, default orchestrator; GET /roles lists them)
GET    /api/v1/conversations                     — List all conversations
GET    /api/v1/conversations/{id}                — Get conversation details
PATCH  /api/v1/conversations/{id}                — Rename a conversation
POST   /api/v1/conversations/{id}/messages       — Send a message (execute a turn)
GET    /api/v1/conversations/{id}/context         — Context breakdown
GET    /api/v1/conversations/{id}/history        — Transcript, every turn
GET    /api/v1/conversations/{id}/trace          — Event journal (nine trace)
POST   /api/v1/conversations/{id}/replay         — One turn reconstructed (nine replay)
DELETE /api/v1/conversations/{id}                — Delete a conversation
POST   /api/v1/conversations/{id}/cancel         — Cancel the running turn
POST   /api/v1/conversations/{id}/plan-mode      — Change a loaded session's plan mode
POST   /api/v1/conversations/{id}/stop           — End the session
GET    /api/v1/conversations/{id}/messages/stream — Live events (SSE)
WS     /ws/v1/conversations/{id}/messages          — Live events + send turns (WebSocket)
```

History, trace and replay read the session's event journal through the daemon,
so they work for a stopped session and for one revived after a restart, and
reading them does not attach to the session.

| Endpoint | Returns |
|----------|---------|
| `GET …/history` | The transcript, oldest first: `user_turn`, `tool_start`, `tool_end`, `sub_agent_start`, `sub_agent_end`, `response` and `turn_error` entries, each with its `turn_number`. A `turn_error` is a turn that ended without a reply, failed or cancelled, and carries its error in `text`. Paged with `limit`/`offset`. |
| `GET …/trace` | Every journal event — `seq`, `turn`, `type`, span ids, timestamp and the payload exactly as journaled. `turn=N` limits it to one turn; `sub_agents=true` adds a `sub_agents` list holding each spawned sub-agent's own trace, recursively, linked to the `seq` of the event that spawned it. |
| `POST …/replay` | Turn `{"turn": N}` reconstructed: trigger and input, each LLM call (request size, token estimate and provider counts, stop reason, requested tools), each tool call with its input, output, timing and outbound HTTP, the sub-agents, and the result. Nothing is re-executed. |

An unknown conversation is `404`; so is a replay of a turn the journal does not
hold.

`POST …/cancel` interrupts the turn in progress and keeps the session: it answers
`{"cancelled": true}`, or `false` when no turn was running, and the turn ends with
the error `turn cancelled` (a `POST …/messages` waiting on it gets a `500` saying
so). `POST …/stop` ends the session instead: its worker stops, its checkpoint is
deleted, so the next turn starts without the earlier context, and the processes it
drives stop. Its transcript and journal stay.

### Goals, workflows, tools, plugins

```
GET    /api/v1/goals              POST /api/v1/goals
GET    /api/v1/goals/{id}         DELETE /api/v1/goals/{id}
POST   /api/v1/goals/{id}/status

GET    /api/v1/workflows          POST /api/v1/workflows/{id}/stop  POST /api/v1/workflows/{id}/fail
GET    /api/v1/board              POST /api/v1/board    (list/create tasks — [board.md](board.md))
GET    /api/v1/board/{id}         PATCH /api/v1/board/{id}   DELETE /api/v1/board/{id}
GET    /api/v1/roles              POST /api/v1/roles     (the role registry — [roles.md](roles.md))
GET    /api/v1/roles/{name}       PATCH /api/v1/roles/{name}   DELETE /api/v1/roles/{name}

GET    /api/v1/skills             POST /api/v1/skills
GET    /api/v1/skills/{name}      PATCH /api/v1/skills/{name}   DELETE /api/v1/skills/{name}

PUT    /api/v1/memory/value       DELETE /api/v1/memory/value?key=…

GET    /api/v1/agents             POST /api/v1/agents
GET    /api/v1/agents/{id}       PATCH /api/v1/agents/{id}     DELETE /api/v1/agents/{id}
POST   /api/v1/agents/{id}/run    POST /api/v1/agents/{id}/approve
GET    /api/v1/agents/{id}/export POST /api/v1/agents/import

GET    /api/v1/tools              GET /api/v1/tools/{name}       DELETE /api/v1/tools/{name}
POST   /api/v1/tools/{name}/call  POST /api/v1/tools/reload
GET    /api/v1/tools/{name}/versions   POST /api/v1/tools/{name}/versions/{version}/restore

GET    /api/v1/plugins            POST /api/v1/plugins/reload   POST /api/v1/plugins/install

GET    /api/v1/processes          GET /api/v1/processes/{id}
POST   /api/v1/processes/{id}/start   POST /api/v1/processes/{id}/stop
POST   /api/v1/processes/{id}/messages
PATCH  /api/v1/processes/{id}

GET    /api/v1/capabilities       POST /api/v1/capabilities/{id}/decision
```

`POST /goals` takes `{"description": "…"}` and creates a top-level goal with its
own pursue session ([goal sessions](goal-sessions.md)); the response's
`pursue_session` is `spawned`, or `limit_reached` when the daemon is at
`[processes] max_running` and the goal is recorded unattended. Adding `"parent_id"`
creates a sub-goal instead, which gets no session (`none`); an unknown parent is
`404`. Adding `"schedule"` makes a top-level goal recurring: a duration of at
least a minute (`"24h"`) or a 5-field cron expression in UTC (`"0 8 * * *"`).
Adding `"role"` runs the goal's pursue session under that role from
`GET /roles`, choosing the tools it may call; empty uses the default
`pursue` role, and an unknown role is refused.

`PATCH /goals/{id}` edits a goal: `{"description": "…"}`, `"schedule"`
(recurring cadence of a top-level goal), and `"role"` (the role its pursue
process runs under) — empty fields are left unchanged, an unknown goal is
`404`, an unknown role or bad schedule `400`. A sub-goal has no process of
its own, so only its description can change.
Its session then does the whole job once per run instead of checking the goal
every five minutes. A goal reads its schedule back in `schedule`; a schedule on
a sub-goal, or one Nine cannot read, is `400`. The API caller creates the goal as the operator, so the role gate on the
agent's `goal_create` tool does not apply — it decides which agents may start
background work, and an authenticated API caller is not an agent.

The role, skill, memory and agent endpoints are the Builder UI's front door
(adr/agents-concept.md A8, Q23): the same store rows the model's own tools write,
one store, two front doors. Role writes compose the role skill's Markdown
(frontmatter `role:` block plus persona body) and go through the skill store; the
daemon refuses writes to builtin- or user-owned skills with `400`. `POST /roles`
takes `all_tools` or a non-empty `tools` allowlist. `PUT /memory/value` takes
`{"key", "value"}`; `DELETE` takes `?key=`. The `/agents` endpoints manage stored
agent definitions; `POST /agents/{id}/run` starts a conversation from the agent,
`GET …/export` downloads its bundle (`agent.json` plus its own database) and
`POST /agents/import` takes `{"tar_base64"}` and lands the agent **staged** until
`POST /agents/{id}/approve`. `POST /plugins/install` takes
`{"files": {name: base64, …}}` (one `<name>.toml` manifest plus its entrypoint).

The `/processes` endpoints are the operator's view of [processes](processes.md):
the roster with each one's state, who stopped it, trigger and budget use; one
process with its recent activity; a start or stop as the operator; and a
message (`{"text": "…"}`) a running live process receives as its next trigger.
An unknown id is `404`; any other refusal — already running, the
`[processes] max_running` cap, a busy or stopped process — is `409 conflict`,
with the reason in the message.

`DELETE /goals/{id}` deletes the goal and every sub-goal beneath it, and stops the
goal's pursue session; the session's transcript and journal are kept. The
response lists the deleted ids. A goal declared by a `[[process]]` block in
`nine.toml` is `409 conflict`, because the next boot would re-create it — remove
the block instead.

`POST /goals/{id}/status` takes `{"status": "…"}`, one of `active`, `paused`,
`done` or `archived`, and returns the updated goal. The status decides whether
the processes bound to the goal run: `paused` stops them, `active` restarts the
ones it stopped, and `done` or `archived` leave them stopped. A process its goal
stopped is restarted this way, not with `/processes/{id}/start`. An unknown
status is `400`, an unknown goal `404`.

`GET /capabilities` returns the capability grants and requests recorded in the store —
each grant with its `source`, one of `default`, `config` or `approved`, and its
`agent_id` when it is a per-agent grant, together with
every request the agent has made. This surface is historical: the sandbox that grants
conferred was removed with the toolvm (adr/modular_nine.md §9.10), so `capability_request`
records the request and then refuses it, and nothing derives grants any more. The one
grant that still governs reach is the per-agent workspace capability
(adr/agent-db-consolidation.md §4/§7a).

`POST /capabilities/{id}/decision` takes `{"action": "approve"|"deny"|"revoke"}`. The
decision is recorded in the store and that is the whole effect — with no sandbox to
confer on, an approval changes nothing about what a tool can do. `approve` and `deny`
take a request id; `revoke` takes a grant id. A bad action, an already-settled request
and an unrevocable grant are all `400`.

`GET /agents/{id}/loop` returns the agent's current loop runtime (adr/agent-db-consolidation.md §2):
the content-addressed blob's provenance, its declared capabilities, the host ABI it was built
against, and its adoption state. The bytes stay in the agent's database — the loop travels with
an export and never runs from anywhere else.

`PUT /agents/{id}/loop` adopts a new loop: `{"blob_base64", "host_abi", ("format",
"capabilities", "source", "author", "origin_hash", "toolchain")}`. The daemon hashes the content
itself and refuses a host-ABI mismatch outright — never a silent adaptation. The adoption enters
probation: the previous loop becomes the rollback target, and the agent's first run decides — a
pass promotes the loop, a failure rolls back and the operator is told.

`PUT /agents/{id}/loop/source` authors a loop from JavaScript — the loop
language, against the host-interface SDK (see [loops.md](loops.md)):
`{"source", ("capabilities", "format")}`. The source is recorded in the agent's
database and the daemon-side Javy toolchain compiles it; the blob is adopted
into probation with the source's hash as provenance. This operator path is the
review of the declarations; the model-facing `loop_write` tool applies the §2
authoring rule (held capabilities) instead. A missing toolchain
(`NINE_JAVY_BIN`) is a `400` with the remedy in the message.

`POST /agents/{id}/loop/rollback` is the explicit form of that floor. Both refusal shapes are
`400`; an unknown agent is `404`. The Builder's loop view is this surface.

`POST /agents/{id}/grants` takes `{"action": "grant"|"deny"|"revoke"}` — the operator's
per-agent workspace decision (adr/agent-db-consolidation.md §2d), the same action
`nine grants workspace` applies. Grants are registry state: the decision takes effect
at the agent's next capability check with no restart, never travels with an export, and
an imported agent holds none until granted here — the Builder's grants view is the
review screen for imports, requests and creation alike. A bad action is `400`.

### LLM completion

```
POST /api/v1/llm/complete   — One LLM completion through the daemon's LLM queue
```

Takes `{"system"?, "messages": [{"role": "user"|"assistant", "text"?, "tool_calls"?}], "tools"?, "max_tokens"?, "think"?}` and returns `{"text"?, "tool_calls"?, "stop_reason", "thinking_used", "usage"}`. The request enters the daemon's single LLM queue, so concurrency, rate limiting and token accounting stay single-owner. Auth is a scoped worker token minted for a registered wasm worker; the operator bearer token is not accepted on this endpoint. A worker token is bound to one agent and revoked when its daemon connection closes (adr/agent-processes.md).

### Other

```
GET /api/v1/notifications   GET /api/v1/skills   GET /api/v1/skills/{name}
POST /api/v1/sessions/attach
GET /api/v1/sessions         GET /api/v1/sessions/{id}   DELETE /api/v1/sessions/{id}
GET /api/v1/reflections      GET /api/v1/backup
GET /api/v1/docs             GET /api/v1/docs/{topic}
GET /api/v1/spec             GET /api/v1/spec/{topic}
GET /api/v1/events           GET /api/v1/questions
```

`GET /sessions` is every session the store holds, process sessions included, as
`nine sessions` lists them; `/conversations` is the conversations alone.
`DELETE /sessions/{id}` erases a session and everything keyed to it, as `nine
session delete` does, and takes the exact id only. `GET /reflections?agent=…`
lists what a reflecting session concluded, oldest first; without `agent`, the
daemon's `self-reflection`.

`GET /backup` downloads a snapshot of the store, written while the daemon runs:
a `.tar.gz` holding the registry database (`nine.db`) and every agent's own
`agents/<id>.db`, each vacuumed into its own file so each is consistent by
construction (adr/agents-concept.md A4, Q33). `?with=workspace` adds the
workspace's files to the same archive, and is `400` when no workspace is
configured. (`nine backup <dest.db>` offline writes the registry database alone.) The daemon
writes the file and the API server streams and removes it, so the two must share
a filesystem. Restoring stays with `nine restore`, with the daemon stopped.

### Workspace and database

```
GET /api/v1/workspace/files?path=   GET|PUT|DELETE /api/v1/workspace/file?path=
GET /api/v1/database/tables         GET|POST /api/v1/database/tables/{table}/rows
PATCH|DELETE /api/v1/database/tables/{table}/rows/{rowid}
POST /api/v1/database/sql
```

The workspace's files and the database processes keep their records in, for an
operator to read and edit. The store is reachable by no endpoint, and the
workspace's `.nine/` by none.

| Endpoint | Does |
|---|---|
| `GET /workspace/files` | one directory, directories first; `path` empty for the root |
| `GET /workspace/file` | the file's bytes, up to 32 MB, as `application/octet-stream` with `nosniff` and `Content-Security-Policy: sandbox`; its version as the `ETag`; `download=true` for an attachment |
| `PUT /workspace/file` | the body becomes the file, its directories made as needed; a replaced file goes to the trash. With `If-Match`, `409` if the file changed since that version. `spill/` is reserved. |
| `DELETE /workspace/file` | a file to the trash, or an empty directory removed; `If-Match` as for `PUT` |
| `GET /database/tables` | the tables and views, with columns, row counts and whether rows have a rowid; not SQLite's own or a virtual table's shadows |
| `GET /database/tables/{table}/rows` | `offset` and `limit` (at most 500): rows in rowid order with their `rowids` |
| `POST …/rows`, `PATCH`, `DELETE …/rows/{rowid}` | insert a row from `{"values": {column: value}}`, change one, delete one |
| `POST /database/sql` | `{"sql": "…", "args": […]}`: a read returns up to 1000 rows, a write `changes` and `last_insert_rowid`, under the policy a process's program has |

A statement the policy refuses, an unknown column or a SQL error is `400`; an
unknown table `404`; no workspace, no database, or a stale `If-Match` `409`. The
operator's database writes are journaled as `sql_write` under `operator`.

`GET /tools` is the whole roster: every tool an agent can call — built-ins with
their input schema, and plugin tools (MCP servers) — with each
plugin's load status. `GET /skills/{name}` returns
one skill with its Markdown body.

`GET /questions` lists the `ask_human` questions still waiting for an answer, oldest
first, with the conversation that asked. A question is answered over that
conversation's [WebSocket](#websocket). `GET /events` is the [journal stream](#journal-stream).

---

## Example: a simple conversation

```bash
# 1. Create a conversation
curl -X POST http://localhost:8080/api/v1/conversations \
  -H "Content-Type: application/json" \
  -d '{"interactive": false}'

# Response: {"id":"abc123-...", "role":"orchestrator", ...}

# 2. Send a message
curl -X POST http://localhost:8080/api/v1/conversations/abc123-.../messages \
  -H "Content-Type: application/json" \
  -d '{"text": "Hello! What are you?"}'

# Response: {"agent_id":"abc123-...", "text":"I'm Nine, ...", "completed_at":"..."}
```

The conversation ID from step 1 is used in all subsequent message, history, trace, and context requests.

---

## Configuration

API configuration in `nine.toml`:

```toml
[api]
enabled = true
port = 8080
host = "localhost"
auth_token = ""
timeout_seconds = 30
max_connections = 100
cors_origins = ["*"]
trusted_proxies = []        # proxies whose X-Forwarded-For the API believes
ui = true                   # serve the web UI at /
```

Environment variable overrides: `NINE_API_PORT`, `NINE_API_HOST`, `NINE_API_AUTH_TOKEN`, `NINE_API_TRUSTED_PROXIES`, `NINE_API_UI`, etc.

### Running behind a reverse proxy

`trusted_proxies` is empty by default, so the API keys rate limiting on the
transport peer address and ignores `X-Forwarded-For` and `X-Real-IP`. Both
headers are set by whoever sends the request: believing them unconditionally
lets a client vary the header to get a fresh rate-limit bucket per request.

With a proxy in front, list it as a bare IP or CIDR block so client addresses
survive the hop:

```toml
[api]
trusted_proxies = ["10.0.0.0/8", "192.168.1.7"]
```

```bash
nine api serve --trusted-proxies 10.0.0.0/8,192.168.1.7
```

The API then reads the forwarding chain right to left and keys on the rightmost
address that is not itself a trusted proxy — the last hop a client could not
have forged. List every proxy in the chain; a hop left out is treated as the
client.

---

## Event stream

`GET /conversations/{id}/messages/stream` follows a session for as long as the
client stays connected. It forwards every turn the session runs — one this client
posted, one another client posted, or a scheduled wake — not only the next one.

```bash
curl -N http://localhost:8080/api/v1/conversations/abc/messages/stream
```

| Event | When |
|-------|------|
| `connected` | Once, after the daemon accepts the watch |
| `tool_start`, `tool_end` | A tool call begins and ends, with its input and output |
| `sub_agent_start`, `sub_agent_end` | A sub-agent is spawned and finishes |
| `response_chunk` | A fragment of the reply, when the model streams |
| `notice` | A session-level notice, such as a capability downgrade |
| `thinking` | A model call begins, with its number in the turn and whether it streams its reasoning |
| `thinking_chunk` | A fragment of the model's reasoning. Not journaled: a reload does not bring it back |
| `stage` | What the turn is doing now, such as waiting for the model |
| `plan_start`, `plan_end` | The turn's planning pass begins and ends |
| `context_update` | The next model call's context is assembled: `context_used` of `context_budget` tokens |
| `response` | The turn's final reply |
| `error` | The turn failed, or the stream ended on the daemon's side |
| `done` | The turn is over; the stream stays open for the next one |

An unknown conversation is `404` before the stream opens. A session that exists
but is not loaded is revived from its checkpoint. An idle stream carries a
`: keepalive` comment every 15 seconds, and the stream is exempt from the
server's request timeout.

---

## Journal stream

`GET /events` follows the whole [event journal](event-journal.md) for as long as
the client stays connected: every session's turns, model and tool calls, process
transitions, and the state changes the store records (approvals, questions,
notifications, goals, workflows). The web UI's live views run on it.

```bash
curl -N -H "Authorization: Bearer $TOKEN" 'http://localhost:8080/api/v1/events?type=goal_*&tail=20'
```

| Event | When |
|-------|------|
| `connected` | Once, with `seq`: the position the stream starts after |
| `journal` | One journal event: `seq`, `agent_id`, `turn`, `type`, `timestamp`, `payload` |
| `reset` | The requested position could not be honoured; the stream continues from `seq`, and a client reloads what it shows |
| `error` | The daemon ended the stream |

| Parameter | Effect |
|-----------|--------|
| `type` | Only these types; `goal_*` matches a prefix. Repeatable. |
| `agent` | Only these sessions or processes. Repeatable. |
| `after` | Resume after this `seq` |
| `Last-Event-ID` header | The same, as a browser sends it on reconnect; it takes precedence over `after` |
| `tail` | With neither, how many earlier events to send first (at most 1000). Without it the stream starts from now. |

Every SSE event's `id` is its journal `seq`. A reconnect with `Last-Event-ID` misses
nothing still in the journal, and the filters do not change that: a batch whose last
events were filtered out still sends their `id`. A position that was scrubbed, is more
than 10,000 events behind, or was never assigned is answered with `reset`. A payload
over 16 KB is sent as `{"omitted": true, "bytes": N}`; the conversation's
[trace](#conversations) has it whole. The stream carries what the journal stores,
prompts and tool output included, so it needs the same token as the rest of the API.

---

## MCP export

`POST /api/v1/mcp` is the export direction of adr/modular_nine.md §6 (P6): the API
server speaks MCP streamable HTTP, so an external MCP client can use the daemon's
tools. `tools/list` is the daemon's `list_tools` roster (resynced on a ticker, so a
`plugins reload` is picked up) and `tools/call` proxies `plugin_call` — the same
surfaces the CLI uses. Sampling and elicitation are refused (the capabilities are
never advertised). The endpoint sits under `/api/`, so it requires the same
authentication as every other API route. OpenAPI cannot describe the MCP protocol,
so like the WebSocket route it is mounted outside the document. The same adapter
backs `nine mcp export`, which serves stdio instead of HTTP. A client POSTs
JSON-RPC to `http://<host>:8080/api/v1/mcp` with `Content-Type: application/json`
and `Accept: application/json, text/event-stream`.

## WebSocket

`/ws/v1/conversations/{id}/messages` carries the event stream's events and lets the
client send on the same connection: turns, answers to an interactive session's
questions, and a cancel. Every message is a JSON text frame with a `type`.

```bash
websocat -H 'Authorization: Bearer secret' ws://localhost:8080/ws/v1/conversations/abc/messages
{"type":"user_turn","text":"What changed in the repo today?"}
```

The server sends each [event stream](#event-stream) event as its fields plus
`type` — `{"type":"tool_start","tool_name":"fetch",…}`, `{"type":"done",…}`,
`{"type":"error","error":{…}}` — and three more:

| Message | Meaning |
|---------|---------|
| `human_input_required` | An interactive session asks a question: `request_id`, `question`, `options`, `timeout_seconds` |
| `queued` | A `user_turn` arrived while the session was mid-turn; it waits for the next turn |
| `human_input_answered` | An answer was delivered |
| `cancel` | Answers a `cancel`: `cancelled`, true when a turn was running |

The client sends:

| Message | Fields |
|---------|--------|
| `user_turn` | `text`, `force_think` |
| `human_input_answer` | `request_id`, `answer` |
| `cancel` | — : cancels the running turn, which then ends with `error` `turn cancelled` |

A turn sent over the socket reports its events and reply like any other turn —
the socket shows every turn the session runs — so nothing is reported twice.
Bad input is answered with an `error` (`invalid_request`) and the connection
stays open. An unknown conversation is `404` before the upgrade.

Authentication, rate limiting and logging apply to the upgrade request. A
browser's `Origin` must match `cors_origins`, which defaults to `*`. The server
pings every 30 seconds and closes a peer that stops answering; the server's
request timeouts do not apply.

---

## Pagination

List endpoints take `limit` and `offset` in the query string and return a
`pagination` block alongside `data`:

```bash
curl 'http://localhost:8080/api/v1/conversations?limit=10&offset=20'
```

```json
{
  "data": [ ... ],
  "pagination": { "limit": 10, "offset": 20, "total": 57, "has_more": true }
}
```

| Parameter | Default | Constraint |
|-----------|---------|------------|
| `limit` | 50 | 1–1000 |
| `offset` | 0 | ≥ 0 |

A malformed or out-of-range value is a `400 invalid_request`, not a silent
fallback to the default. An `offset` past the end returns an empty page.

Paging is offset based; there is no cursor. The daemon returns a full result
set per call, so a cursor would only re-encode the offset.

---

## Query parameters, not request bodies

Four operations take arguments in the query string. They previously took a JSON
body on `GET`/`DELETE`, which OpenAPI 3.x leaves undefined — generated clients
drop it and Swagger UI will not send it.

| Operation | Parameters |
|-----------|------------|
| `GET /conversations/{id}/context` | `verbose` |
| `GET /conversations/{id}/trace` | `turn`, `sub_agents` |
| `GET /notifications` | `all`, `limit`, `offset` |
| `DELETE /conversations/{id}` | `force` |

```bash
curl 'http://localhost:8080/api/v1/conversations/abc/trace?turn=3&sub_agents=true'
curl -X DELETE 'http://localhost:8080/api/v1/conversations/abc?force=true'
```

A body sent to these operations is ignored.

---

## Error format

All errors follow a consistent shape:

```json
{
  "error": {
    "code": "not_found",
    "message": "conversation not found",
    "details": { "id": "abc123" }
  }
}
```

Standard error codes: `invalid_request` (400), `unauthorized` (401), `forbidden` (403), `not_found` (404), `conflict` (409), `timeout` (408), `too_many_requests` (429), `server_error` (500), `not_implemented` (501), `service_unavailable` (503).

---

## Hot-reload behavior

In the container, the API server is the image's entrypoint (`node dist/cmd/nine/main.js api serve`). It starts the daemon on its socket if it is not running, then serves. The API server polls for `/tmp/nine.sock` on startup, so it waits for the daemon to be ready before accepting requests.

## Limits

| Limit | Detail |
|-------|--------|
| Local transport underneath | The API server is a translation layer over the daemon's Unix socket, so it runs on the same host as the daemon. It is also the only way to reach Nine over a network: the socket itself carries no authentication, and `auth_token` is the API server's. |
| Browser WebSocket clients cannot send the token | A browser's WebSocket API sets no `Authorization` header, so with `auth_token` set a browser reaches the socket only through a proxy that adds it. Non-browser clients send the header. |
| A slow stream reader loses events | The daemon queues up to 1024 events per stream or socket; a client that falls further behind loses the excess rather than stalling the session's turn. A WebSocket write that cannot complete in 10 seconds closes the socket. |
| `ask_human` is answerable over the WebSocket only | The SSE stream does not carry `human_input_required`, and no REST endpoint answers one. An interactive conversation driven without the WebSocket waits out each question's timeout. |
| The journal stream resumes within bounds | A client more than 10,000 events behind, or whose next events were scrubbed, gets `reset` and starts from now. |
| Startup races the daemon | The API server polls for the daemon socket on startup and refuses requests until the daemon is ready. |
