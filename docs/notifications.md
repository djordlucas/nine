# Notifications

Nine's human-facing feed: one row per event worth your attention, readable in
the CLI (`nine notifications`), the web UI inbox, and — since the
`[notifications]` sinks — pushed to a webhook, ntfy topic, or email address.

## What lands in the feed

| Producer | Example entry |
|----------|---------------|
| `notify_user` tool (any agent) | "agent finished the report" |
| Supervisor reactions | "goal … stalled … — paused", "agent … reported a capability gap: …" |
| Process budgets | "Process goal:… spent its budget for the day", "… has failed 3 times in a row" |
| Capability requests | a request an agent made that an operator must grant |
| Genesis boot | first-boot summary |

Every entry is a row in the `user_notifications` table **and** a `notification`
event in the append-only journal — the journal event is what the sinks
subscribe to, so one hook point covers every producer.

## How it flows

```mermaid
flowchart LR
    subgraph Producers
        A[notify_user tool]
        B[Supervisor reactions]
        C[Process budgets]
        D[Capability requests]
    end

    subgraph Daemon
        J[(event journal<br/>notification event)]
        T[(user_notifications<br/>table)]
        SUB[sinks dispatcher<br/>subscriber cursor]
    end

    subgraph Readers
        CLI[nine notifications]
        UI[web UI inbox]
    end

    A & B & C & D -->|UserNotificationCreate| T
    T -->|journals| J
    J --> SUB
    T --> CLI
    T --> UI
```

Reads (`nine notifications`, the UI) come straight from the table. Sinks come
from the journal: the dispatcher is a cursor-backed subscriber, so it resumes
where it left off after a restart.

## Sinks (outbound push)

Configure `[[notifications.sink]]` blocks in `nine.toml` (see
[Configuration](configuration.md) for the full reference):

```toml
[[notifications.sink]]
type = "webhook"
url  = "https://hooks.example.com/nine"   # POST {"id","agent_id","message"}

[[notifications.sink]]
type  = "ntfy"
url   = "https://ntfy.sh"
topic = "nine-alerts"

[[notifications.sink]]
type      = "email"
smtp_host = "smtp.example.com"
from      = "nine@localhost"
to        = ["ops@example.com"]
```

```mermaid
flowchart TD
    E[notification journal event] --> D{sinks dispatcher<br/>fan-out, concurrent}
    D --> W[webhook sink<br/>HTTP POST JSON]
    D --> N[ntfy sink<br/>HTTP POST to url/topic]
    D --> M[email sink<br/>SMTP, TLS per port]
    W -->|2xx| OK1[logged delivered]
    W -->|error/non-2xx| F[logged, skipped<br/>others unaffected]
    N --> OK1
    M --> OK1
```

```mermaid
sequenceDiagram
    participant P as Producer
    participant J as Journal
    participant D as Dispatcher
    participant S as Sink
    P->>J: append notification event (committed)
    D->>J: follow from cursor
    J-->>D: event
    D->>S: POST / send (10s timeout)
    alt success
        S-->>D: 2xx / 250
        D->>J: advance cursor
    else failure
        D->>J: log and advance cursor anyway<br/>(entry is not re-sent later)
    end
    Note over D,J: crash between send and cursor advance<br/>→ event redelivered → sink may see a duplicate
```

## Semantics and limits

| Limit | Detail |
|-------|--------|
| At-least-once | A daemon crash between a successful send and the cursor advance can deliver one entry twice. Sinks should dedup on `id` if that matters. |
| No retry queue | A failed send is logged and skipped — it is not re-attempted later; the feed table remains the durable record. |
| Failure isolation | Sinks run concurrently per event; one failing sink never blocks the others or the journal cursor. |
| Ordering | Per-sink, events are delivered in journal `seq` order (the subscriber is serial). Across sinks, no ordering guarantee. |
| Credentials in URLs | ntfy tokens etc. in a sink URL are redacted in logs (`logsafe`). |
| Email transport | Plain SMTP with STARTTLS when offered (port 587 default); implicit TLS on 465; optional AUTH. No queueing — `smtp.SendMail` is synchronous with a 10s HTTP-equivalent timeout on the HTTP sinks. |
| Off by default | No `[notifications]` section means feed-only; nothing leaves the machine. |
