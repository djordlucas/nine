# Daemon

The daemon is a Unix-socket server that routes user turns to per-conversation agent loops and persists state via checkpoints.

## Component diagram

```mermaid
flowchart TD
    subgraph Client["Client (CLI / API server)"]
        CLI[nine CLI]
        C[daemon.Client]
        CLI -->|"EnsureDaemon() auto-starts if not running"| C
    end

    subgraph Daemon["Daemon (Unix Socket Server)"]
        SOCK[Unix Socket\n.sock file]
        D[Daemon]
        DISPATCH[dispatch\nrouter]

        SOCK -->|"Accept conn\nper goroutine"| D
        D --> DISPATCH
    end

    subgraph Runners["Per-Conversation AgentWorkers"]
        R1[AgentWorker A]
        R2[AgentWorker B]
        INBOX[inbox chan\nbuffered=1]
        LOOP[agent.Loop\nLLM calls]

        R1 --> INBOX
        INBOX --> LOOP
    end

    subgraph Storage["Persistence"]
        CKPT[CheckpointStore\nSave / Load]
        NOTIF[NotifStore\nFetch]
    end

    subgraph Supervisor["Supervisor"]
        SUP[Supervisor\ndurable cursor over the journal]
        EVENTS["EventAgentCompletes\nEventGoalStalls\nEventGapReported\nEventPluginCrashed"]
        REACT[logged; stalls pause the goal,\ngaps reach the operator feed]

        SUP --> EVENTS
        EVENTS --> REACT
    end

    C -->|"newline-delimited JSON\nnew_conversation / attach\nuser_turn / status\nlist_* / workflow_*\nplugin_call"| SOCK

    DISPATCH -->|"new_conversation"| R1
    DISPATCH -->|"attach → load checkpoint"| CKPT
    CKPT -->|"checkpoint data"| R1
    DISPATCH -->|"user_turn"| R1

    R1 -->|"prependNotifications"| NOTIF
    LOOP -->|"result"| R1
    R1 -->|"SaveCheckpoint after turn"| CKPT
    R1 -->|"onComplete callback"| SUP

    LOOP -->|"progress events\ntool_start / tool_end\ncontext_update\nresponse_chunk"| D
    D -->|"streaming progress\n+ response + done"| C

    DISPATCH -->|"list_* / status\nworkflow_stop/fail\nplugin_call"| D

    style Daemon fill:#1e3a5f,color:#fff
    style Client fill:#1a3a2a,color:#fff
    style Runners fill:#3a1a1a,color:#fff
    style Storage fill:#2a2a1a,color:#fff
    style Supervisor fill:#2a1a3a,color:#fff
```

## Key flows

### 1. Startup
`EnsureDaemon` auto-forks the process if no daemon is reachable on the socket; the client then connects over the Unix socket.

### 2. Conversations
- `new_conversation` — creates an `AgentWorker` with a fresh `agent.Loop`
- `attach` — restores a worker from the `CheckpointStore` if not already in memory

### 3. Turn processing
`user_turn` queues into the worker's `inbox` channel (capacity 1, serializing turns). The worker:
1. Prepends any pending notifications from `NotifStore`
2. Runs the LLM loop via `agent.Loop.Run`
3. Checks for stall (consecutive no-tool turns)
4. Saves a checkpoint to `CheckpointStore`
5. Calls `onComplete` callback

### 4. Streaming progress
While the loop runs, events flow back to the client in real time:
- `tool_start` / `tool_end` — tool call lifecycle with input/output
- `context_update` — context window usage
- `response_chunk` — streamed text tokens
- `thinking_chunk` — streamed reasoning tokens (when `[llm] thinking` is enabled)

The final `response` + `done` messages are sent once the turn completes.

### 5. Supervisor
Receives events asynchronously, through a durable cursor over the journal so a
posted event survives a restart. Every event is logged, and three of the four
act (R-SUP.3):

- `EventGoalStalls` — the owning goal is paused (its processes stop via the
  process runner) and the stall is posted to the operator notification feed
- `EventGapReported` — the reported gap is posted to the operator feed
- `EventAgentCompletes` — logged only (liveness; it fires after every turn)
- `EventPluginCrashed` — logged; restarting the subprocess is the plugin
  manager's responsibility, and no agent-reachable path rebuilds a plugin
  (R-PLUG.7)

### 6. Direct dispatch (no runner)
These message types are handled synchronously in the dispatch loop:
- `status` — uptime, active agents, loaded plugins
- `list_goals` / `list_reflections` / `list_workflows`
- `workflow_stop` / `workflow_fail`
- `list_tools` — all available tools grouped by plugin
- `plugin_call` — bypasses the LLM, calls a tool directly: core-intercepted tools
  (`memory_*`, `file_*`, `skill_*`, `doc_*`) through the daemon's core dispatcher,
  everything else through the owning plugin

## Protocol

All messages are newline-delimited JSON (`Msg` struct). The full message type reference and the client used by the CLI and the API server live in `src/protocol`, kept separate from the daemon implementation so client code doesn't pull in the whole runtime.

## Source files

| File | Responsibility |
|------|---------------|
| `daemon.ts` | Unix socket server, connection handling, dispatch |
| `agent_worker.ts` | Per-conversation agent loop wrapper, stall detection, checkpointing |
| `supervisor.ts` | Async event intake over a durable journal cursor |
| `store.ts` | SQL-backed `CheckpointStore` and `NotifStore` implementations |

The wire protocol and client live in `protocol`:

| File | Responsibility |
|------|---------------|
| `types.ts`, `messages.ts` | Shared types: `Msg`, `ProgressEvent`, `StatusInfo` |
| `client.ts` | Client-side dial, `EnsureDaemon`, typed request methods |

## Limits

| Limit | Detail |
|-------|--------|
| Local clients only | The daemon listens on a Unix socket, so every client runs on the same host, with no authentication and no transport security on that socket. Reaching it over the network means running `nine api`, which has its own auth ([api.md](api.md)) and translates to this same socket. |
| One turn at a time per conversation | Each worker's inbox has capacity 1, so turns are strictly sequential within a conversation. Concurrency is across conversations, not within one. |
| Supervisor reactions are minimal | `EventGoalStalls` pauses the owning goal and `EventGapReported` reaches the operator feed; `EventAgentCompletes` is liveness-only and a crashed plugin is the manager's to restart. Nothing self-modifies (no plugin generation, no config rewrite). |
| Reattach replays a bounded window | A client that disconnects mid-turn does not lose the turn: it completes, and `attach` returns up to 50 buffered tool and sub-agent events plus the last completed response, falling back to a journal-derived replay when the in-memory ring is empty. What is *not* replayed is the text stream — `response_chunk` events are not buffered, so a reattaching client sees the finished response rather than watching it arrive. |
