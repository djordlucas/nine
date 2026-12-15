import { Fragment } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { api, errorMessage, get } from '../api/client';
import { ago } from '../format';
import { attentionEvents, loadAttention, scopeOf, type CapabilityRequest, type Grant } from '../inbox';
import { shortId } from '../journal';
import { useLive } from '../live';
import { ask } from '../components/Confirm';
import { Loading } from '../components/Loading';
import { ErrorBox } from '../components/ErrorBox';
import detail from '../components/Detail.module.css';
import styles from './Inbox.module.css';
import { Icon } from '../components/Icon';

/**
 * The Inbox (adr/web-ui.md §5): what waits for the operator — capability
 * requests to approve or deny, questions a conversation asked — then the
 * notifications, and the capabilities in force.
 */
export function Inbox() {
  const [retries, setRetries] = useState(0);
  const { data, error } = useLive(loadAttention, attentionEvents, retries);
  const reqs = data?.requests.length ?? 0;
  const qs = data?.questions.length ?? 0;
  return (
    <div class={styles.inbox}>
      {error && <ErrorBox message={error} onRetry={() => setRetries((n) => n + 1)} />}
      {data && (reqs + qs) > 0 && (
        <p class={`card ${styles.summary}`} role="status">
          <Icon name="inbox" size={16} />
          <span>
            {reqs > 0 && <strong>{reqs} capability request{reqs === 1 ? '' : 's'}</strong>}
            {reqs > 0 && qs > 0 && ' and '}
            {qs > 0 && <strong>{qs} question{qs === 1 ? '' : 's'}</strong>} waiting for you below.
          </span>
        </p>
      )}
      <Requests requests={data?.requests} />
      <Questions data={data} />
      <Notifications />
      <Grants grants={data?.grants} />
    </div>
  );
}

function Requests({ requests }: { requests?: CapabilityRequest[] }) {
  return (
    <section class={`card ${detail.detail}`} aria-labelledby="requests-h">
      <h2 id="requests-h" class={styles.title}>
        Capability requests {requests && requests.length > 0 && <span class={styles.count}>{requests.length}</span>}
      </h2>
      {!requests && <Loading />}
      {requests && requests.length === 0 && <p class="empty">No request is waiting.</p>}
      {requests && requests.length > 0 && (
        <ul class={styles.items}>
          {requests.map((r) => (
            <Request key={r.id} r={r} />
          ))}
        </ul>
      )}
    </section>
  );
}

function Request({ r }: { r: CapabilityRequest }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decide = async (action: 'approve' | 'deny') => {
    if (action === 'approve' && !(await ask({ title: `Grant ${r.capability}?`, message: `Scope: ${scopeOf(r.params)}. The tools Nine writes may use it.`, confirm: 'Approve' }))) return;
    setBusy(true);
    setError(null);
    const { data, error: e } = await api.POST('/capabilities/{id}/decision', {
      params: { path: { id: r.id } },
      body: { action },
    });
    setBusy(false);
    if (!data) setError(errorMessage(e, 'Could not record the decision.'));
  };
  return (
    <li class={styles.item}>
      <p class={styles.what}>
        {r.tool_name ? (
          <>
            <a href={`/builder/tools/${encodeURIComponent(r.tool_name)}`}>{r.tool_name}</a> wants{' '}
          </>
        ) : (
          'Nine wants '
        )}
        <code>{r.capability}</code> <span class="muted">({scopeOf(r.params)})</span>
      </p>
      {r.reason && <p class={styles.reason}>“{r.reason}”</p>}
      <p class={`muted ${styles.meta}`}>
        {r.agent_id && (
          <>
            from <a href={`/conversations/${r.agent_id}`}>{shortId(r.agent_id)}</a> ·{' '}
          </>
        )}
        {ago(r.created_at)}
      </p>
      <div class={detail.actions}>
        <button type="button" class={`${detail.action} ${detail.primary}`} disabled={busy} onClick={() => void decide('approve')}>
          Approve
        </button>
        <button type="button" class={`${detail.action} ${detail.danger}`} disabled={busy} onClick={() => void decide('deny')}>
          Deny
        </button>
      </div>
      {error && <p class="error">{error}</p>}
    </li>
  );
}

function Questions({ data }: { data: Awaited<ReturnType<typeof loadAttention>> | null }) {
  const qs = data?.questions;
  return (
    <section class={`card ${detail.detail}`} aria-labelledby="questions-h">
      <h2 id="questions-h" class={styles.title}>
        Questions {qs && qs.length > 0 && <span class={styles.count}>{qs.length}</span>}
      </h2>
      {!qs && <Loading />}
      {qs && qs.length === 0 && <p class="empty">No conversation is waiting for an answer.</p>}
      {qs && qs.length > 0 && (
        <ul class={styles.items}>
          {qs.map((q) => (
            <li key={q.id} class={styles.item}>
              <p class={styles.what}>{q.question}</p>
              {q.options && q.options.length > 0 && <p class="muted">Options: {q.options.join(' · ')}</p>}
              <p class={`muted ${styles.meta}`}>
                asked {ago(q.created_at)},{' '}
                <span class={expiresIn(q.expires_at).urgent ? styles.expiring : undefined}>
                  expires {expiresIn(q.expires_at).text}
                </span>
              </p>
              <div class={detail.actions}>
                <a class={`${detail.action} ${detail.secondary} ${styles.linkButton}`} href={`/conversations/${q.agent_id}`}>
                  Answer in the conversation
                </a>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Notifications() {
  const [marked, setMarked] = useState(0);
  const [filter, setFilter] = useState('');
  const [unseenOnly, setUnseenOnly] = useState(false);
  const { data, error } = useLive(
    async () => {
      const list =
        (await get(api.GET('/notifications', { params: { query: { all: true, limit: 1000 } } }), 'notifications')).data ?? [];
      return [...list].sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? '')).slice(0, 100);
    },
    ['notification'],
    marked,
  );
  const unseen = data?.filter((n) => !n.seen).length ?? 0;
  const f = filter.trim().toLowerCase();
  const shown = (data ?? []).filter((n) => (!unseenOnly || !n.seen) && (!f || (n.message ?? '').toLowerCase().includes(f)));
  // Opening the Inbox is reading it: what it shows as new is marked seen,
  // and stays highlighted until the page is left.
  useEffect(() => {
    if (unseen > 0) void api.GET('/notifications', { params: { query: { limit: 1000 } } });
  }, [unseen > 0]);
  return (
    <section class={`card ${detail.detail}`} aria-labelledby="notifications-h">
      <header class={detail.head}>
        <h2 id="notifications-h" class={styles.title}>
          Notifications {unseen > 0 && <span class={styles.count}>{unseen} new</span>}
        </h2>
        <button type="button" class={`${detail.action} ${detail.iconAction}`} onClick={() => setMarked((n) => n + 1)} aria-label="Refresh" title="Refresh">
          <Icon name="reload" size={16} />
        </button>
      </header>
      <div class={styles.noteFilter}>
        <input
          class="input"
          type="search"
          aria-label="Filter notifications"
          placeholder="Filter notifications"
          value={filter}
          onInput={(e) => setFilter(e.currentTarget.value)}
        />
        <button type="button" class={`buttonSecondary ${styles.unseenToggle}`} aria-pressed={unseenOnly} onClick={() => setUnseenOnly((v) => !v)}>
          Unseen only
        </button>
      </div>
      {error && <ErrorBox message={error} onRetry={() => setMarked((n) => n + 1)} />}
      {!data && !error && <Loading />}
      {data && data.length === 0 && <p class="empty">No notifications.</p>}
      {data && data.length > 0 && shown.length === 0 && <p class="empty">No notification matches.</p>}
      {shown.length > 0 && (
        <ul class={styles.notes}>
          {groupByDay(shown).map((g) => (
            <Fragment key={g.key}>
              <li class={styles.dayHeader} aria-hidden="true">
                {g.label}
              </li>
              {g.items.map((n) => (
                <li key={n.id} class={n.seen ? undefined : styles.unseen}>
                  <span class={styles.note}>{n.message}</span>
                  <span class={`muted ${styles.meta}`}>
                    {n.agent_id && (
                      <>
                        <a href={`/conversations/${n.agent_id}`}>{shortId(n.agent_id)}</a> ·{' '}
                      </>
                    )}
                    {ago(n.created_at)}
                  </span>
                </li>
              ))}
            </Fragment>
          ))}
        </ul>
      )}
    </section>
  );
}

const sourceLabels: Record<string, string> = {
  default: 'from the workspace root',
  config: 'from nine.toml',
  approved: 'approved by you',
};

function Grants({ grants }: { grants?: Grant[] }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const revoke = async (g: Grant) => {
    if (!(await ask({ title: `Revoke ${g.capability}?`, message: `Scope: ${scopeOf(g.params)}. Tools that use it lose it.`, confirm: 'Revoke', danger: true }))) return;
    setBusy(g.id);
    setError(null);
    const { data, error: e } = await api.POST('/capabilities/{id}/decision', {
      params: { path: { id: g.id } },
      body: { action: 'revoke' },
    });
    setBusy(null);
    if (!data) setError(errorMessage(e, 'Could not revoke it.'));
  };
  return (
    <section class={`card ${detail.detail}`} aria-labelledby="grants-h">
      <h2 id="grants-h" class={styles.title}>
        Capabilities in force
      </h2>
      <p class="muted">What the tools Nine writes may use. Only grants you approved can be revoked here.</p>
      {error && <p class="error">{error}</p>}
      {!grants && <Loading />}
      {grants && grants.length === 0 && <p class="muted">None.</p>}
      {grants && grants.length > 0 && (
        <ul class={styles.notes}>
          {grants.map((g) => (
            <li key={g.id}>
              <span class={styles.note}>
                <code>{g.capability}</code> <span class="muted">({scopeOf(g.params)})</span>
              </span>
              <span class={`muted ${styles.meta}`}>{sourceLabels[g.source] ?? g.source}</span>
              {g.source === 'approved' && (
                <button type="button" class={`${detail.action} ${detail.danger}`} disabled={busy === g.id} onClick={() => void revoke(g)}>
                  Revoke
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * When a question expires, relative to now: "in 5 min", "in 2 h", or
 * "expired". Urgent under ten minutes, when the asking agent is close to
 * timing out.
 */
function expiresIn(iso: string | undefined, now = Date.now()): { text: string; urgent: boolean } {
  if (!iso) return { text: 'soon', urgent: false };
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return { text: 'soon', urgent: false };
  const s = Math.round((t - now) / 1000);
  if (s <= 0) return { text: 'expired', urgent: true };
  if (s < 3600) return { text: `in ${Math.max(1, Math.floor(s / 60))} min`, urgent: s < 600 };
  return { text: `in ${Math.floor(s / 3600)} h`, urgent: false };
}

type Notification = { id?: string; message?: string; agent_id?: string; created_at?: string; seen?: boolean };

type DayGroup = { key: string; label: string; items: Notification[] };

/** The shown notifications in day buckets, newest day first (the list is sorted). */
function groupByDay(list: Notification[]): DayGroup[] {
  const groups: DayGroup[] = [];
  for (const n of list) {
    const d = new Date(n.created_at ?? '');
    const key = Number.isNaN(d.getTime()) ? 'unknown' : d.toDateString();
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.items.push(n);
    else groups.push({ key, label: dayLabel(d), items: [n] });
  }
  return groups;
}

/** A bucket's heading: Today, Yesterday, else the weekday and date. */
function dayLabel(d: Date): string {
  if (Number.isNaN(d.getTime())) return 'Unknown date';
  const now = new Date();
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(d)) / 86400000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  });
}
