import { useState } from 'preact/hooks';
import { api, errorMessage, get } from '../api/client';
import { ago } from '../format';
import { useLive } from '../live';
import { actionsFor, processState, stoppedReason, used, type Process } from '../processes';
import { Area } from '../components/Area';
import { controlClass } from '../components/Field';
import { ask } from '../components/Confirm';
import { Loading } from '../components/Loading';
import detail from '../components/Detail.module.css';
import styles from './Processes.module.css';
import { Icon } from '../components/Icon';
import { Chat } from './Chat';

/** The event types that mean a process changed. */
export const processEvents = ['process_*', 'standing_*', 'goal_status'];

/** A route parameter as written, whether or not the router decoded it. */
export function param(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

/** The path of a process; its id may hold a colon or a slash. */
export function processPath(id: string): string {
  return `/processes/${encodeURIComponent(id)}`;
}

/**
 * A process's session as a chat, live, to watch: its turns, tool calls and
 * reasoning as they happen. Read-only; the process drives it, and the
 * operator's way in is Message it on the process.
 */
/** The middle of a process agent's activity: its session as a read-only chat. */
export function ProcessChat({ id }: { id: string }) {
  // Its session exists once the process has run a turn; until then there is
  // nothing to watch.
  const { data, error } = useLive(
    async () => {
      const p = await get(api.GET('/processes/{id}', { params: { path: { id } } }), 'the process');
      if (!p.session) return { session: '', ran: false };
      const { response } = await api.GET('/conversations/{id}', { params: { path: { id: p.session } } });
      return { session: p.session, ran: response.status !== 404 };
    },
    ['process_*', 'standing_*', 'turn_end'],
  );
  if (error) return <p class="card error">{error}</p>;
  if (!data) return <Loading />;
  return data.ran ? (
    <Chat key={data.session} id={data.session} readOnly />
  ) : (
    <div class={styles.watch}>
      <a class={detail.back} href="/conversations" aria-label="All agents">‹</a>
      <p class="empty">This process has not run a turn yet. Its activity appears here once it has.</p>
    </div>
  );
}

/** The right side of a process agent's activity: what is specific to it (or its goal). */
export function ProcessPanel({ id }: { id: string }) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const { data: p, error } = useLive(
    async () => {
      const { data, error: e, response } = await api.GET('/processes/{id}', { params: { path: { id } } });
      if (response.status === 404) return null;
      if (!data) throw new Error(errorMessage(e, 'Could not load the process.'));
      return data;
    },
    processEvents,
  );

  const act = async (run: () => Promise<{ data?: { message?: string }; error?: unknown }>, done: string) => {
    setBusy(true);
    setOutcome(null);
    const { data, error: e } = await run();
    setBusy(false);
    setOutcome(data ? { ok: true, text: data.message || done } : { ok: false, text: errorMessage(e, 'The daemon refused.') });
  };

  if (error) return <p class="card error">{error}</p>;
  if (p === null) return <p class="empty">No process {id}. It may have been removed.</p>;
  if (!p) return <Loading />;

  const can = actionsFor(p);
  const path = { params: { path: { id } } };
  const start = () => act(() => api.POST('/processes/{id}/start', path), 'Started.');
  const stop = async () => {
    if (!(await ask({ title: `Stop ${id}?`, message: 'It stays stopped until you start it again.', confirm: 'Stop' }))) return;
    void act(() => api.POST('/processes/{id}/stop', path), 'Stopped.');
  };
  const resume = (goal: string) =>
    act(
      async () => {
        const r = await api.POST('/goals/{id}/status', { params: { path: { id: goal } }, body: { status: 'active' } });
        return { data: r.data ? { message: 'Goal resumed; its processes start again.' } : undefined, error: r.error };
      },
      'Goal resumed.',
    );

  return (
    <div class={detail.detail}>
      <header class={detail.head}>
        <div class={detail.title}>
          <h2>{p.id}</h2>
          <span class="muted">
            <span class={`${detail.badge} ${detail[processState(p)]}`}>{processState(p)}</span> {p.mode} · {p.tool}
          </span>
        </div>
        <div class={detail.actions}>
          {can.resumeGoal && (
            <button type="button" class={`${detail.action} ${detail.primary}`} disabled={busy} onClick={() => void resume(can.resumeGoal!)}>
              Resume goal
            </button>
          )}
          {can.start && (
            <button
              type="button"
              class={`${detail.action} ${detail.iconAction}`}
              disabled={busy}
              onClick={() => void start()}
              aria-label={p.state === 'failing' ? 'Retry now' : 'Start'}
              title={p.state === 'failing' ? 'Retry now' : 'Start this process'}
            >
              <Icon name={p.state === 'failing' ? 'reload' : 'play'} size={16} />
            </button>
          )}
          {can.stop && (
            <button type="button" class={`${detail.action} ${detail.iconAction}`} disabled={busy} onClick={stop} aria-label="Stop" title="Stop this process">
              <Icon name="stop" size={16} />
            </button>
          )}
        </div>
      </header>

      {outcome && (
        <p class={outcome.ok ? detail.notice : 'error'} role="status">
          {outcome.text}
        </p>
      )}
      {p.state === 'stopped' && <p class={detail.notice}>{stoppedReason(p)}</p>}
      {p.state === 'failing' && p.last_error && (
        <p class={`${detail.notice} error`}>
          {p.failures ?? 0} failure(s) in a row: {p.last_error}
        </p>
      )}

      <Facts p={p} />
      <Budget p={p} />
      {can.send && <Send id={id} />}
      <Recent p={p} />
    </div>
  );
}

function Facts({ p }: { p: Process }) {
  return (
    <dl class={detail.facts}>
      <dt>Trigger</dt>
      <dd>{p.trigger}</dd>
      {p.role && (
        <>
          <dt>Role</dt>
          <dd>{p.role}</dd>
        </>
      )}
      {p.session && (
        <>
          <dt>Session</dt>
          <dd>
            <code>{p.session}</code>
            {p.attached ? ' (shared)' : ''}
          </dd>
        </>
      )}
      {p.goal && (
        <>
          <dt>Goal</dt>
          <dd>
            {/* A goal is its pursue process — this page — so the id is text,
                not a link back to itself. */}
            <code>{p.goal}</code>
          </dd>
        </>
      )}
      {p.report_to && (
        <>
          <dt>Reports to</dt>
          <dd>
            <a href={processPath(p.report_to)}>{p.report_to}</a>
          </dd>
        </>
      )}
      <dt>Calls</dt>
      <dd>
        {p.calls ?? 0}
        {p.cycles ? `, ${p.cycles} cycles` : ''}
      </dd>
      {p.last_call_at && (
        <>
          <dt>Last call</dt>
          <dd>{ago(p.last_call_at)}</dd>
        </>
      )}
      {p.next_at && p.state !== 'stopped' && (
        <>
          <dt>Next</dt>
          <dd>{new Date(p.next_at).toLocaleString()}</dd>
        </>
      )}
      {p.stopped_at && p.state === 'stopped' && (
        <>
          <dt>Stopped</dt>
          <dd>{ago(p.stopped_at)}</dd>
        </>
      )}
      <dt>Written by</dt>
      <dd>{p.generated ? 'Nine' : 'the operator'}</dd>
    </dl>
  );
}

function Budget({ p }: { p: Process }) {
  const b = p.budget;
  return (
    <section class={detail.section} aria-labelledby="budget-h">
      <h3 id="budget-h">Budget today</h3>
      <div class={styles.meters}>
        <Meter label="Turns" n={b.turns} of={b.turns_per_day} />
        <Meter label="Tokens" n={b.tokens} of={b.tokens_per_day} />
      </div>
      {b.resets_at && <p class="muted">The day ends {new Date(b.resets_at).toLocaleString()}.</p>}
    </section>
  );
}

function Meter({ label, n, of }: { label: string; n: number; of: number }) {
  const f = used(n, of);
  return (
    <label class={styles.meter}>
      <span>
        {label} <span class="muted">{of > 0 ? `${n.toLocaleString()} of ${of.toLocaleString()}` : `${n.toLocaleString()}, no limit`}</span>
      </span>
      <meter min={0} max={1} high={0.8} value={f} />
    </label>
  );
}

function Send({ id }: { id: string }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const send = async (e: Event) => {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    setOutcome(null);
    const { data, error } = await api.POST('/processes/{id}/messages', { params: { path: { id } }, body: { text } });
    setBusy(false);
    if (data) {
      setText('');
      setOutcome({ ok: true, text: data.message || 'Sent.' });
    } else {
      setOutcome({ ok: false, text: errorMessage(error, 'The process could not take the message.') });
    }
  };
  return (
    <section class={detail.section} aria-labelledby="send-h">
      <h3 id="send-h">Message it</h3>
      <form class={styles.send} onSubmit={(e) => void send(e)}>
        <Area
          class={controlClass}
          rows={2}
          max={200}
          aria-label="Message to the process"
          placeholder="It receives this as its next trigger."
          value={text}
          onInput={(e) => setText(e.currentTarget.value)}
        />
        <button type="submit" class="button" disabled={busy || !text.trim()}>
          Send
        </button>
      </form>
      {outcome && (
        <p class={outcome.ok ? 'muted' : 'error'} role="status">
          {outcome.text}
        </p>
      )}
    </section>
  );
}

function Recent({ p }: { p: Process }) {
  const recent = [...(p.recent ?? [])].reverse();
  return (
    <section class={detail.section} aria-labelledby="recent-h">
      <h3 id="recent-h">Recent activity</h3>
      {recent.length === 0 && <p class="empty">Nothing yet.</p>}
      {recent.length > 0 && (
        <ol class={styles.recent}>
          {recent.map((r, i) => (
            <li key={i}>
              <span class={styles.outcome}>{r.outcome}</span>
              <span class={styles.what}>{r.detail}</span>
              <time class="muted" dateTime={r.at}>
                {ago(r.at)}
              </time>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
