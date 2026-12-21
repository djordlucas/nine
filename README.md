<div align="center">

```
 ▄▄▄▄▄▄▄
 █     █
 █ ▀▀▀
 █ ▄▄▄
 █     █
 █     █
 ▀▀▀▀▀▀▀
```

# NINE

**A self-contained AI agent daemon.**
It remembers, schedules, delegates, browses, and improves itself —
while never touching its own code.

`daemon/client` · `TypeScript / Node.js` · `one binary, one socket`

[![TypeScript](https://img.shields.io/badge/TypeScript-strict-141414?style=flat-square&logo=typescript&logoColor=%23ffffff&labelColor=%23ff4d00)](https://www.typescriptlang.org/)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-141414?style=flat-square&logo=node.js&logoColor=%23ffffff&labelColor=%23ff4d00)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/tests-vitest-141414?style=flat-square&logo=vitest&logoColor=%23ffffff&labelColor=%23ff4d00)](https://vitest.dev/)

**[01 — WHAT IS NINE](#01--what-is-nine)** · **[02 — WHAT NINE DOES](#02--what-nine-does)** · **[03 — QUICK START](#03--quick-start)** · **[04 — WEB UI](#04--web-ui)** · **[05 — DOCS](#05--docs)**

</div>

---

## ▚ 01 — WHAT IS NINE?

Nine is a **persistent background daemon** that runs AI agent loops for you —
not a chat window that forgets everything when you close the tab.

```bash
./dist/nine "What files are in the current directory?"   # one-shot turn
nine goal start "migrate the blog to a new CMS"           # background goal
nine api serve                                            # web UI on your box
```

A single process owns the conversations, the memory, the schedules and the
tool catalog. CLI, HTTP API and Web UI are all thin clients over one Unix
socket.

> **FIXED SHAPE.** Nine writes skills, plugins and workflows at runtime —
> never its own code or configuration. Its executable shape is fixed.

---

## ▚ 02 — WHAT NINE DOES

| | | |
|---|---|---|
| `01` | **Persistent memory** | Conversations survive restarts; history is shared across every client. |
| `02` | **ReAct agent loop** | Reason → act → observe, with thinking, planning and plan approval gates. |
| `03` | **Background goals** | Each top-level goal gets its own session that keeps working between your turns. |
| `04` | **Sub-agents** | Delegate to per-role workers, spawned as Wasm modules in a sandbox. |
| `05` | **The board** | A shared task queue: the orchestrator posts, workers claim and complete. |
| `06` | **Scheduling** | Interval and cron wake triggers for standing agents. |
| `07` | **Plugin catalog** | Built-in tools, MCP servers and user plugins — extend it without forking. |
| `08` | **Browser automation** | Drive a real browser via Playwright's MCP server. |
| `09` | **Skills** | Nine writes its own skills to get better at what you actually do. |
| `10` | **Human-in-the-loop** | `ask_human` and approval gates when it needs you. |
| `11` | **Event journal** | Append-only record of every model exchange and tool call. |
| `12` | **Notifications** | A human-facing feed pushed to webhook / ntfy / email. |
| `13` | **Workflows** | Persistent multi-step execution plans for sub-agent delegation. |
| `14` | **Backup & restore** | Operational by design: retention, upgrade and recovery built in. |

---

## ▚ 03 — QUICK START

**Docker (one container, no compose):**

```bash
make up
```

**Native:**

```bash
make all
./dist/nine "What files are in the current directory?"
```

Nine auto-starts the daemon on first use. Later calls share the same running
daemon and conversation history. Configure your LLM provider in `nine.toml`
before the first run — see [docs/configuration.md](docs/configuration.md).

---

## ▚ 04 — WEB UI

`nine api serve` puts a **brutalist web dashboard** at `/`: paper and ink,
one accent, monospace, 2px rules, square corners, hard offset shadows.
Sign in, watch live conversations, manage goals, agents and the board —
all against the same daemon the CLI uses.

```
┌──────────────────────────────────────────┐
│ NINE ▸ inbox ▸ goals ▸ agents ▸ board    │
├──────────────────────────────────────────┤
│ > _                                      │
│   ███  hard shadows only                 │
└──────────────────────────────────────────┘
```

---

## ▚ 05 — DOCS

| | |
|---|---|
| `→` Getting started | [Installation](docs/installation.md) · [Usage](docs/usage.md) · [Configuration](docs/configuration.md) |
| `→` Architecture | [Topology](docs/architecture.md) · [Daemon](docs/daemon.md) · [HTTP API](docs/api.md) · [Agent loop](docs/agent-loop.md) |
| `→` Features | [Plugins](docs/plugins.md) · [Skills](docs/skills.md) · [Workflows](docs/workflows.md) · [Processes](docs/processes.md) · [Scheduling](docs/scheduling.md) |
| `→` Reference | [Glossary](docs/glossary.md) · [Evals](docs/evals.md) · [Model compatibility](docs/model-compatibility.md) · [Roadmap](docs/roadmap.md) |

Full index: [docs/README.md](docs/README.md) · Design rationale: [adr/](adr/README.md)

---

<div align="center">

```
paper. ink. one accent. one daemon.
```

</div>
