/**
 * Package notify fans the human-facing notification feed (user_notifications,
 * `nine notifications`) out to configured sinks — webhook, ntfy, email
 * (ROADMAP §5 F-e). The Dispatcher is a journal subscriber: every
 * UserNotificationCreate journals a `notification` event, so one hook point
 * covers every producer (notify_user, supervisor reactions, budget pauses).
 *
 * Delivery is at-least-once like any journal subscription: a sink may see a
 * duplicate if the daemon dies between the sink call and the cursor advance.
 *
 * Port note: Go's context.Context maps to `AbortSignal | undefined` here —
 * undefined plays the role of context.Background() (never cancelled).
 */
import { log } from "../util/logger.js";
import { value as logsafeValue } from "../logsafe/logsafe.js";
import type { NotificationSinkConfig } from "../config/config.js";
import { EvNotification } from "../memory/journal_state.js";
import type { SessionEvent } from "../memory/events.js";
import { EmailSink } from "./email.js";

// Notification is one feed entry to deliver.
export interface Notification {
  id: string;
  agent_id?: string;
  message: string;
}

// Sink delivers one notification to one destination.
export interface Sink {
  name(): string; // for logs; redacted via logsafe
  send(signal: AbortSignal | undefined, n: Notification): Promise<void>;
}

// httpTimeoutMs is the whole-request bound on every sink POST
// (Go: var httpClient = &http.Client{Timeout: 10 * time.Second}).
const httpTimeoutMs = 10_000;

// post issues one POST with the shared 10s whole-request timeout combined with
// the caller's signal. Go's http.Client{Timeout} is a whole-request bound
// (headers + body), which is what AbortSignal.timeout gives fetch.
async function post(
  signal: AbortSignal | undefined,
  url: string,
  body: string,
  headers: Record<string, string>,
): Promise<Response> {
  const t = AbortSignal.timeout(httpTimeoutMs);
  const sig = signal !== undefined ? AbortSignal.any([signal, t]) : t;
  // Go: http.NewRequestWithContext(ctx, POST, url, body) + httpClient.Do(req);
  // a request-construction or transport failure rejects, like Go's error return.
  const resp = await fetch(url, { method: "POST", headers, body, signal: sig });
  // Go: defer resp.Body.Close() — release the body without needing to read it.
  try {
    await resp.body?.cancel();
  } catch {
    // body already errored; the status code is what matters
  }
  return resp;
}

// WebhookSink POSTs the notification as JSON to a URL.
export class WebhookSink implements Sink {
  constructor(readonly url: string) {}

  name(): string {
    return "webhook:" + logsafeValue(this.url);
  }

  async send(signal: AbortSignal | undefined, n: Notification): Promise<void> {
    const body = JSON.stringify(n); // Go: json.Marshal — cannot fail for this struct
    const resp = await post(signal, this.url, body, { "Content-Type": "application/json" });
    if (resp.status >= 300) {
      throw new Error(`webhook ${logsafeValue(this.url)}: status ${resp.status}`);
    }
  }
}

// NtfySink POSTs the message to an ntfy topic.
export class NtfySink implements Sink {
  constructor(
    readonly server: string, // base URL, e.g. https://ntfy.sh
    readonly topic: string,
    readonly title: string,
  ) {}

  name(): string {
    return "ntfy:" + logsafeValue(this.server) + "/" + this.topic;
  }

  async send(signal: AbortSignal | undefined, n: Notification): Promise<void> {
    // Go: strings.TrimSuffix(s.Server, "/") + "/" + s.Topic (one trailing slash).
    const base = this.server.endsWith("/") ? this.server.slice(0, -1) : this.server;
    const url = `${base}/${this.topic}`;
    const headers: Record<string, string> = {
      "Content-Type": "text/plain; charset=utf-8",
      Title: this.title !== "" ? this.title : "nine",
      Priority: "default",
    };
    const resp = await post(signal, url, n.message, headers);
    if (resp.status >= 300) {
      throw new Error(`ntfy ${this.name()}: status ${resp.status}`);
    }
  }
}

// sinksFromConfig builds the configured sinks; a bad entry is an error at boot.
export function sinksFromConfig(cfgs: NotificationSinkConfig[]): Sink[] {
  const sinks: Sink[] = [];
  for (let i = 0; i < cfgs.length; i++) {
    const c = cfgs[i]!;
    switch (c.type) {
      case "webhook":
        sinks.push(new WebhookSink(c.url));
        break;
      case "ntfy":
        sinks.push(new NtfySink(c.url, c.topic, c.title));
        break;
      case "email":
        sinks.push(
          new EmailSink({
            host: c.smtp_host,
            port: c.smtp_port,
            from: c.from,
            to: c.to,
            username: c.username,
            password: c.password,
            subject: c.title,
          }),
        );
        break;
      default:
        // Go: fmt.Errorf("[[notifications.sink]] #%d: unknown type %q", i+1, c.Type)
        throw new Error(`[[notifications.sink]] #${i + 1}: unknown type ${JSON.stringify(c.type)}`);
    }
  }
  return sinks;
}

// parseNotificationPayload mirrors Go's
// json.Unmarshal(ev.Payload, &struct{ ID, Message string }): invalid JSON or a
// wrong field type throws (the subscriber logs the poison event and skips it),
// missing fields unmarshal to "".
function parseNotificationPayload(payload: unknown): { id: string; message: string } {
  // memory's SessionEvent.payload is `unknown` (json.RawMessage port): normally
  // the already-parsed JSON value, but accept a raw JSON string too.
  const v: unknown = typeof payload === "string" ? JSON.parse(payload) : payload;
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new Error("json: cannot unmarshal payload into notification event");
  }
  const rec = v as Record<string, unknown>;
  const out = { id: "", message: "" };
  for (const k of ["id", "message"] as const) {
    const f = rec[k];
    if (f === undefined) continue;
    if (typeof f !== "string") {
      throw new Error(`json: cannot unmarshal ${typeof f} into struct field .${k} of type string`);
    }
    out[k] = f;
  }
  return out;
}

// Dispatcher is a subscribe.Handler over journaled `notification` events that
// fanned out to every sink. Sinks run concurrently; a failing sink is logged
// and does not block the others or wedge the cursor.
export class Dispatcher {
  constructor(private readonly sinks: Sink[]) {}

  id(): string {
    return "notification-sinks";
  }

  types(): string[] {
    return [EvNotification];
  }

  async handle(signal: AbortSignal | undefined, ev: SessionEvent): Promise<void> {
    const p = parseNotificationPayload(ev.payload);
    // agent_id has omitempty on the wire: an empty agent_id is left unset so
    // JSON.stringify drops it, same as Go.
    const n: Notification = {
      id: p.id,
      agent_id: ev.agent_id !== "" ? ev.agent_id : undefined,
      message: p.message,
    };

    // Go: sync.WaitGroup over one goroutine per sink; wg.Wait(). A sink error
    // is logged and swallowed — Handle itself only fails on a poison payload.
    await Promise.all(
      this.sinks.map(async (s) => {
        try {
          await s.send(signal, n);
        } catch (err) {
          log.warn("notification sink failed", "sink", s.name(), "id", n.id, "err", err);
        }
      }),
    );
    // Go returns nil here unconditionally.
  }
}

export function newDispatcher(sinks: Sink[]): Dispatcher {
  return new Dispatcher(sinks);
}
