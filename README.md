<div align="center">

<img src="docs/img/logo-nine.svg" width="160" alt="Nine logo" />

# NINE

**A self-contained AI agent daemon.**
It remembers, schedules, delegates, browses, and improves itself —
while never touching its own code.

`daemon/client` · `TypeScript / Node.js` · `one binary, one socket`

[![TypeScript](https://img.shields.io/badge/TypeScript-strict-141414?style=flat-square&logo=typescript&logoColor=%23ffffff&labelColor=%23ff4d00)](https://www.typescriptlang.org/)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-141414?style=flat-square&logo=node.js&logoColor=%23ffffff&labelColor=%23ff4d00)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/tests-vitest-141414?style=flat-square&logo=vitest&logoColor=%23ffffff&labelColor=%23ff4d00)](https://vitest.dev/)

**[▸ WHAT IS NINE](#▚-what-is-nine)** · **[▸ WHAT NINE DOES](#▚-what-nine-does)** · **[▸ QUICK START](#▚-quick-start)** · **[▸ WEB UI](#▚-web-ui)** · **[▸ DOCS](#▚-docs)**

</div>

---

## ▚ WHAT IS NINE?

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

## ▚ WHAT NINE DOES

| | | |
|---|---|---|
| 🧠 | **Persistent memory** | Conversations survive restarts; history is shared across every client. |
| 🔁 | **ReAct agent loop** | Reason → act → observe, with thinking, planning and plan approval gates. |
| 🎯 | **Background goals** | Each top-level goal gets its own session that keeps working between your turns. |
| 🤝 | **Sub-agents** | Delegate to per-role workers, spawned as Wasm modules in a sandbox. |
| 📋 | **The board** | A shared task queue: the orchestrator posts, workers claim and complete. |
| ⏱ | **Scheduling** | Interval and cron wake triggers for standing agents. |
| 🔌 | **Plugin catalog** | Built-in tools, MCP servers and user plugins — extend it without forking. |
| 🌐 | **Browser automation** | Drive a real browser via Playwright's MCP server. |
| 🛠 | **Skills** | Nine writes its own skills to get better at what you actually do. |
| ✋ | **Human-in-the-loop** | `ask_human` and approval gates when it needs you. |
| 📜 | **Event journal** | Append-only record of every model exchange and tool call. |
| 🔔 | **Notifications** | A human-facing feed pushed to webhook / ntfy / email. |
| 🗺 | **Workflows** | Persistent multi-step execution plans for sub-agent delegation. |
| 💾 | **Backup & restore** | Operational by design: retention, upgrade and recovery built in. |

---

## ▚ QUICK START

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

## ▚ WEB UI

`nine api serve` puts a **web dashboard** at `/`: a clean, modern interface
with light and dark themes, responsive down to a phone — live conversations
and tool calls, agents, goals, the builder, data, the event journal and system
views, all against the same daemon the CLI uses.

<div align="center">

<img src="docs/img/web_dashboard.png" alt="Nine web UI — dashboard, light theme" width="880" />

</div>

| | |
|---|---|
| <img src="docs/img/web_chat.png" alt="Live conversation with tool calls" width="430" /> | <img src="docs/img/web_processes.png" alt="Agents roster: processes, conversations, goals" width="430" /> |
| <img src="docs/img/web_tools.png" alt="Builder: tools and plugins" width="430" /> | <img src="docs/img/web_memory.png" alt="Builder: memory keys" width="430" /> |
| <img src="docs/img/web_journal.png" alt="Event journal" width="430" /> | <img src="docs/img/web_inspect.png" alt="System: sessions" width="430" /> |
| <img src="docs/img/web_config.png" alt="System: configuration" width="430" /> | <img src="docs/img/web_dashboard_dark.png" alt="Dashboard, dark theme" width="430" /> |

Phone layout:

<div align="center">

<img src="docs/img/web_chat_phone.png" alt="Conversation on a phone" width="240" />

</div>

---

## ▚ DOCS

| | |
|---|---|
| 🚀 Getting started | [Installation](docs/installation.md) · [Usage](docs/usage.md) · [Configuration](docs/configuration.md) |
| 🏛 Architecture | [Topology](docs/architecture.md) · [Daemon](docs/daemon.md) · [HTTP API](docs/api.md) · [Agent loop](docs/agent-loop.md) |
| ⚙️ Features | [Plugins](docs/plugins.md) · [Skills](docs/skills.md) · [Workflows](docs/workflows.md) · [Processes](docs/processes.md) · [Scheduling](docs/scheduling.md) |
| 📚 Reference | [Glossary](docs/glossary.md) · [Evals](docs/evals.md) · [Model compatibility](docs/model-compatibility.md) · [Roadmap](docs/roadmap.md) |

Full index: [docs/README.md](docs/README.md) · Design rationale: [adr/](adr/README.md)

---

<div align="center">

**clean. calm. one accent. one daemon.**

</div>
