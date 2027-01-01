import { useMemo, useState } from 'preact/hooks';
import { api, errorMessage, get } from '../api/client';
import { ago, until } from '../format';
import { attentionEvents, loadAttention, scopeOf, type CapabilityRequest, type Grant } from '../inbox';
import { useLive } from '../live';
import { ask } from '../components/Confirm';
import { Loading } from '../components/Loading';
import { ErrorBox } from '../components/ErrorBox';
import { Icon } from '../components/Icon';
import { Button } from '../components/Button';
import { Chip } from '../components/Chip';
import { Page } from '../components/Page';
import styles from './Inbox.module.css';

/**
 * Inbox (adr/web-ui.md §5): everything waiting for the operator — a summary
 * strip, capability requests to approve or deny, questions to answer in
 * their conversation (with their relative expiry), notifications grouped by day
 * with unseen marked, and the grants an approval put in force. The Shell
 * badges this section with the request and question count.
 */
export function Inbox() {
  const attention = useLive(loadAttention, attentionEvents);
  const notifs = useLive(
    async () => (await get(api.GET('/notifications', { params: { query: { all: true, limit: 200 } } }), 'notifications')).data ?? [],
    ['notification'],
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  const decide = async (r: CapabilityRequest, action: 'approve' | 'deny') => {
    if (action === 'approve' && !(await ask({ title: `Grant ${r.capability}?`, message: `Scope: ${scopeOf(r.params)}. The tools Nine writes may use it.`, confirm: 'Approve' }))) return;
    setBusy(r.id ?? null);
    setErr(null);
    const { data: ok, error: e } = await api.POST('/capabilities/{id}/decision', {
      params: { path: { id: r.id! } },
      body: { action },
    });
    setBusy(null);
    if (!ok) setErr(errorMessage(e, 'Could not record the decision.'));
  };

  const revoke = async (g: Grant) => {
    if (!(await ask({ title: `Revoke ${g.capability}?`, message: 'The agent loses it at its next capability check.', confirm: 'Revoke', danger: true }))) return;
    setBusy(`grant:${g.id}`);
    setErr(null);
    const { data: ok, error: e } = await api.POST('/capabilities/{id}/decision', {
      params: { path: { id: g.id! } },
      body: { action: 'revoke' },
    });
    setBusy(null);
    if (!ok) setErr(errorMessage(e, 'Could not revoke the grant.'));
  };

  // Notifications grouped by day, newest day first, with a free-text filter.
  const days = useMemo(() => {
    const q = filter.trim().toLowerCase();
    type Notif = NonNullable<typeof notifs.data>[number];
    const byDay = new Map<string, Notif[]>();
    for (const n of notifs.data ?? []) {
      if (q && !(n.message ?? '').toLowerCase().includes(q)) continue;
      const key = dayKey(n.created_at);
      const list = byDay.get(key) ?? [];
      list.push(n);
      byDay.set(key, list);
    }
    return [...byDay.entries()]
      .map(([key, list]) => ({ key, label: dayLabel(key), items: list }))
      .sort((a, b) => (a.key < b.key ? 1 : -1));
  }, [notifs.data, filter]);

  if (attention.error) return <ErrorBox message={attention.error} />;
  if (!attention.data || !notifs.data) return <Loading />;
  const { requests, questions, grants } = attention.data;
  const revocable = grants.filter((g) => g.source === 'approved');
  const unseen = (notifs.data ?? []).filter((n) => !n.seen).length;
  const empty = requests.length === 0 && questions.length === 0;

  return (
    <Page title="Inbox">
      {err && <ErrorBox message={err} />}

      <ul class={styles.summary} aria-label="Summary">
        <li>
          <a href="#requests"><Chip tone={requests.length ? 'accent' : 'muted'}>{requests.length} request{requests.length === 1 ? '' : 's'}</Chip></a>
        </li>
        <li>
          <a href="#questions"><Chip tone={questions.length ? 'accent' : 'muted'}>{questions.length} question{questions.length === 1 ? '' : 's'}</Chip></a>
        </li>
        <li>
          <a href="#notifications"><Chip tone={unseen ? 'warn' : 'muted'}>{unseen} unseen of {notifs.data.length}</Chip></a>
        </li>
        <li>
          <Chip tone="muted">{revocable.length} grant{revocable.length === 1 ? '' : 's'} in force</Chip>
        </li>
      </ul>

      {empty && requests.length === 0 && questions.length === 0 && (
        <p class={`empty ${styles.emptyNote}`}>Nothing waits for you — requests and questions land here as they come.</p>
      )}

      {requests.length > 0 && (
        <section class={styles.group} id="requests" aria-label="Capability requests">
          <h2 class={styles.groupH}>
            <Icon name="shield" size={14} /> Capability requests <span class="muted">{requests.length}</span>
          </h2>
          <ul class={styles.list}>
            {requests.map((r) => (
              <li key={r.id} class={`card ${styles.item}`}>
                <div class={styles.what}>
                  <Icon name="shield" size={14} />
                  {r.agent_id ? (
                    <a href={`/conversations/${encodeURIComponent(r.agent_id)}`}>{r.agent_id}</a>
                  ) : (
                    'Nine'
                  )}{' '}
                  {r.tool_name ? (
                    <>
                      via <a href={`/builder/tools/${encodeURIComponent(r.tool_name)}`}>{r.tool_name}</a> wants{' '}
                    </>
                  ) : (
                    'wants '
                  )}
                  <code>{r.capability}</code> <span class="muted">({scopeOf(r.params)})</span>
                  {r.created_at && <span class={styles.age}>{ago(r.created_at)}</span>}
                </div>
                {r.reason && <p class={`muted ${styles.reason}`}>“{r.reason}”</p>}
                <div class={styles.actions}>
                  <Button size="sm" disabled={busy === r.id} onClick={() => void decide(r, 'approve')}>
                    Approve
                  </Button>
                  <Button variant="secondary" size="sm" disabled={busy === r.id} onClick={() => void decide(r, 'deny')}>
                    Deny
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {questions.length > 0 && (
        <section class={styles.group} id="questions" aria-label="Questions">
          <h2 class={styles.groupH}>
            <Icon name="help" size={14} /> Questions <span class="muted">{questions.length}</span>
          </h2>
          <ul class={styles.list}>
            {questions.map((q) => (
              <li key={q.id} class={`card ${styles.item}`}>
                <div class={styles.what}>
                  <Icon name="help" size={14} />
                  <a href={`/conversations/${encodeURIComponent(q.agent_id)}`}>{q.agent_id}</a> asks
                  <span class={styles.age}>
                    {ago(q.created_at)} · <span data-expired={until(q.expires_at) === 'expired'}>{until(q.expires_at)}</span>
                  </span>
                </div>
                <p class={styles.reason}>{q.question}</p>
                {q.options && q.options.length > 0 && <p class={`muted ${styles.reason}`}>{q.options.join(' · ')}</p>}
                <div class={styles.actions}>
                  <Button size="sm" href={`/conversations/${encodeURIComponent(q.agent_id)}`}>
                    Answer in conversation
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section class={styles.group} id="notifications" aria-label="Notifications">
        <h2 class={styles.groupH}>
          <Icon name="bell" size={14} /> Notifications <span class="muted">{unseen} unseen</span>
        </h2>
        <input
          class={`input ${styles.filter}`}
          type="search"
          placeholder="Filter notifications"
          value={filter}
          onInput={(e) => setFilter((e.target as HTMLInputElement).value)}
          aria-label="Filter notifications"
        />
        {days.length === 0 && <p class="empty">No notifications{filter ? ' match the filter' : ' yet'}.</p>}
        {days.map((d) => (
          <div key={d.key} class={styles.day}>
            <h3 class={styles.dayH}>{d.label}</h3>
            <ul class={styles.list}>
              {d.items.map((n) => (
                <li key={n.id ?? n.created_at} class={`card ${styles.notif} ${n.seen ? '' : styles.unseen}`}>
                  {!n.seen && <span class={styles.dot} aria-label="unseen" title="unseen" />}
                  <span class={styles.notifText}>
                    {n.agent_id && (
                      <>
                        <a href={`/conversations/${encodeURIComponent(n.agent_id)}`}>{n.agent_id}</a>{' '}
                      </>
                    )}
                    {n.message ?? ''}
                  </span>
                  {n.created_at && <span class={styles.age}>{ago(n.created_at)}</span>}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </section>

      {revocable.length > 0 && (
        <section class={styles.group} aria-label="Grants in force">
          <h2 class={styles.groupH}>
            <Icon name="shield" size={14} /> Grants in force <span class="muted">{revocable.length}</span>
          </h2>
          <ul class={styles.list}>
            {revocable.map((g) => (
              <li key={g.id} class={`card ${styles.item}`}>
                <div class={styles.what}>
                  <Icon name="shield" size={14} />
                  {g.agent_id ? (
                    <a href={`/conversations/${encodeURIComponent(g.agent_id)}`}>{g.agent_id}</a>
                  ) : (
                    'daemon'
                  )}{' '}
                  holds <code>{g.capability}</code> <span class="muted">({scopeOf(g.params)})</span>
                  {g.created_at && <span class={styles.age}>{ago(g.created_at)}</span>}
                </div>
                <div class={styles.actions}>
                  <Button variant="secondary" size="sm" disabled={busy === `grant:${g.id}`} onClick={() => void revoke(g)}>
                    Revoke
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </Page>
  );
}

/** A notification's day as a sort key: YYYY-MM-DD in local time. */
function dayKey(iso: string | undefined): string {
  const d = iso ? new Date(iso) : new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** A day key as a heading: Today, Yesterday, then the date. */
function dayLabel(key: string): string {
  const today = dayKey(undefined);
  const y = new Date(Date.now() - 86400000);
  const p = (n: number) => String(n).padStart(2, '0');
  const yesterday = `${y.getFullYear()}-${p(y.getMonth() + 1)}-${p(y.getDate())}`;
  if (key === today) return 'Today';
  if (key === yesterday) return 'Yesterday';
  const [yy, mm, dd] = key.split('-').map(Number);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[mm - 1]} ${dd}${yy !== new Date().getFullYear() ? ` ${yy}` : ''}`;
}
