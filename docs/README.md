# Nine user guide

Nine is a self-contained AI agent daemon. It runs a persistent background
process that handles tasks, manages memory, runs background goals and
workflows, and improves itself by writing skills. It does not modify its own
code or configuration at runtime — its executable shape is fixed.

New to Nine: read [Installation](installation.md), then [CLI usage](usage.md),
then [Configuration](configuration.md). Everything else is reference.

## Quick start

The daemon runs as one container; there is no docker-compose.

```bash
make up        # build and run the daemon
```

Native build:

```bash
npm ci
make all
npm run nine -- "What files are in the current directory?"
```

Nine auto-starts the daemon on first use. Later calls share the same running
daemon and conversation history. Configure your LLM provider in `nine.toml`
before the first run.

## Getting started

| Document | Covers |
|----------|--------|
| [Installation](installation.md) | Build from source, Docker, first run |
| [Container image](docker-image.md) | The published image: registries, tags, verification, configuration |
| [CLI usage](usage.md) | Commands, one-shot turns, background tasks |
| [Configuration](configuration.md) | `nine.toml` reference, LLM providers, environment variables |
| [Operations](operations.md) | Backup, restore, upgrade, and what retention is already discarding |

## Architecture

Ordered outside in.

| Document | Covers |
|----------|--------|
| [Architecture](architecture.md) | Topology, concurrency, turn lifecycle, boot sequence, invariants |
| [Daemon](daemon.md) | Unix socket server, message dispatch, conversation lifecycle |
| [HTTP API](api.md) | REST endpoints, OpenAPI spec, authentication, `nine api` |
| [Web UI](web-ui.md) | The browser UI `nine api serve` serves at `/`: signing in, sections, security headers |
| [AgentWorker](runner.md) | Per-conversation loop wrapper, stall detection, checkpointing |
| [Agent loop](agent-loop.md) | The ReAct implementation: reason, act, observe |
| [Wasm agents](wasm-agents.md) | Running sub-agent loops as Wasm modules (`spawn = "wasm"`), the wasm-runner, and sandboxed `go_run` |
| [Loops](loops.md) | The agent's runtime as agent state: the JS loop language, the Javy toolchain, authoring and probation (agent-db-consolidation §2) |
| [Context builder](context-builder.md) | Token budgeting, message trimming, tool relevance ranking |
| [Processes](processes.md) | Everything between your turns: goal sessions, standing agents, self-reflection, condition triggers, and slice processes (standing tools); triggers and events, budgets, the database; the `[[process]]` block. Processes Nine used to write are removed with the toolvm, and genesis is suspended |
| [Board](board.md) | The shared task queue: the orchestrator posts tasks, workers claim and complete them; model tools, operator CRUD (CLI/API/UI), delivery and guards |
| [Roles](roles.md) | Worker kinds as data: persona and enforced tool allowlist |
| [Event journal](event-journal.md) | Append-only record of every model exchange and tool call; subscribing to it |
| [Tool selection](tool-selection.md) | Pre-turn ranking and mid-turn search over the tool catalog |
| [Goal sessions](goal-sessions.md) | The background session paired with each top-level goal |
| [Thinking and planning](thinking-and-planning.md) | Reasoning before acting, and plan approval |

## Features

| Document | Covers |
|----------|--------|
| [Plugins](plugins.md) | The tool catalog — built-in tools and MCP servers — and how shared tooling is configured |
| [Plugin transport](plugins-http-transport.md) | HTTP over a Unix socket: the contract and concurrency bounds |
| [Plugin capabilities](plugin-capabilities.md) | Per-plugin settings, cache directories, and long-running jobs |
| [Browser automation](browser.md) | Driving a browser via Playwright's MCP server |
| [Large tool output](tool-output.md) | Caps, spilling to the store, reading back by reference |
| [Skills](skills.md) | What skills are; creating and managing them |
| [Self-documentation](self-documentation.md) | How Nine retrieves its own bundled docs and spec |
| [Workflows](workflows.md) | Persistent multi-step execution plans for sub-agent delegation |
| [Pre-defined agents](predefined-agents.md) | Standing agents declared in config |
| [Scheduling](scheduling.md) | Interval and cron wake triggers for standing agents |
| [Human-in-the-loop](hitl.md) | `ask_human` and approval gates for interactive sessions |
| [Self-improvement and boundaries](self-modification.md) | Skill writing, and what Nine will not change |
| [Personalities](personalities.md) | Packaging a configured Nine as a specialized agent |
| [Queued messages](queued-messages.md) | Sending input while a session is busy |
| [Notifications](notifications.md) | The human-facing feed and pushing it to webhook / ntfy / email sinks |

## Reference

| Document | Covers |
|----------|--------|
| [Glossary](glossary.md) | Every concept in one place, grouped by topic |
| [Versioning](versioning.md) | Release, plugin-protocol, tool-ABI, config, and schema versioning |
| [Evals](evals.md) | Replay and live-model tracks, the case schema, the feature map |
| [Model compatibility](model-compatibility.md) | Models Nine has run against, results, hardware |
| [Roadmap](roadmap.md) | What is still missing or partial, undated |

## Limits

| Limit | Detail |
|-------|--------|
| No search across documents | `nine docs <topic>` renders one document. The agent's `doc_search` tool searches the set; a reader on the command line does not have an equivalent. |
| Index maintained by hand | A new document under `docs/` does not appear here automatically. |
| Design rationale is elsewhere | These documents describe present behavior only. Why a design was chosen lives in [`adr/`](../adr/README.md), which does not ship in the binary. |
