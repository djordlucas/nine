import { useState } from 'preact/hooks';
import { api, errorMessage } from '../api/client';
import { ago } from '../format';
import { attentionEvents, loadAttention, scopeOf, type CapabilityRequest, type Grant } from '../inbox';
import { useLive } from '../live';
import { ask } from '../components/Confirm';
import { Loading } from '../components/Loading';
import { ErrorBox } from '../components/ErrorBox';
import { Icon } from '../components/Icon';
import styles from './Inbox.module.css';

/**
 * Inbox (adr/web-ui.md §5): everything waiting for the operator — capability
 * requests to approve or deny, questions to answer in their conversation,
 * and the grants an approval put in force. The Shell badges this section
 * with their count.
 */
export function Inbox() {
  const { data, error } = useLive(loadAttention, attentionEvents);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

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

  if (error) return <ErrorBox message={error} />;
  if (!data) return <Loading />;

  const revocable = data.grants.filter((g) => g.source === 'approved');
  const empty = data.requests.length === 0 && data.questions.length === 0;

  return (
    <div class={styles.inbox}>
      <h1 class={styles.h}>Inbox</h1>
      {err && <ErrorBox message={err} />}
      {empty && (
        <p class="empty">
          Nothing waits for you. Capability requests and questions land here; grants you have approved are listed below.
        </p>
      )}

      {data.requests.length > 0 && (
        <section class={styles.group} aria-label="Capability requests">
          <h2 class={styles.groupH}>
            <Icon name="shield" size={14} /> Capability requests <span class="muted">{data.requests.length}</span>
          </h2>
          <ul class={styles.list}>
            {data.requests.map((r) => (
              <li key={r.id} class={`card ${styles.item}`}>
                <div class={styles.what}>
                  <Icon name="shield" size={14} />
                  {r.agent_id ? (
                    <>
                      <a href={`/conversations/${encodeURIComponent(r.agent_id)}`}>{r.agent_id}</a>{' '}
                    </>
                  ) : (
                    'Nine '
                  )}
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
                  <button type="button" class="button buttonCompact" disabled={busy === r.id} onClick={() => void decide(r, 'approve')}>
                    Approve
                  </button>
                  <button type="button" class="buttonSecondary buttonCompact" disabled={busy === r.id} onClick={() => void decide(r, 'deny')}>
                    Deny
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.questions.length > 0 && (
        <section class={styles.group} aria-label="Questions">
          <h2 class={styles.groupH}>
            <Icon name="help" size={14} /> Questions <span class="muted">{data.questions.length}</span>
          </h2>
          <ul class={styles.list}>
            {data.questions.map((q) => (
              <li key={q.id} class={`card ${styles.item}`}>
                <div class={styles.what}>
                  <Icon name="help" size={14} />
                  <a href={`/conversations/${encodeURIComponent(q.agent_id)}`}>{q.agent_id}</a> asks{' '}
                  <span class={styles.age}>{ago(q.created_at)}</span>
                </div>
                <p class={styles.reason}>{q.question}</p>
                {q.options && q.options.length > 0 && (
                  <p class={`muted ${styles.reason}`}>{q.options.join(' · ')}</p>
                )}
                <div class={styles.actions}>
                  <a class="button buttonCompact" href={`/conversations/${encodeURIComponent(q.agent_id)}`}>
                    Answer in conversation
                  </a>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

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
                  <button type="button" class="buttonSecondary buttonCompact" disabled={busy === `grant:${g.id}`} onClick={() => void revoke(g)}>
                    Revoke
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
