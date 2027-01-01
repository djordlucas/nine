import { useLive } from '../live';
import { api, get } from '../api/client';
import { ago } from '../format';
import { attentionEvents, loadAttention } from '../inbox';
import { byAttention, processState, type Process } from '../processes';
import { processEvents } from './Processes';
import { Loading } from '../components/Loading';
import { ErrorBox } from '../components/ErrorBox';
import { Icon } from '../components/Icon';
import { Card } from '../components/Card';
import { Chip } from '../components/Chip';
import { Page } from '../components/Page';
import styles from './Dashboard.module.css';

/**
 * Home, the dashboard (adr/web-ui.md §5): daemon status and model, processes
 * running against max_running (failing and paused first), what waits for the
 * operator, recent notifications, active goals, recent conversations — each
 * tile linking to its section. Everything reloads when the event stream says
 * the underlying list changed.
 */
export function Dashboard() {
  const status = useLive(async () => get(api.GET('/status'), 'the daemon status'), ['process_*', 'standing_*', 'turn_*']);
  const procs = useLive(
    async () => {
      const [list, st] = await Promise.all([get(api.GET('/processes', { params: { query: { limit: 1000 } } }), 'processes'), get(api.GET('/status'), 'the daemon status')]);
      return { list: byAttention(list.data ?? []) as Process[], max: st.max_running ?? 0 };
    },
    processEvents,
  );
  const attention = useLive(loadAttention, attentionEvents);
  // all=true so the tile does not mark notifications seen as a side effect;
  // the unseen count is computed here and the Inbox shows the unseen markers.
  const notifs = useLive(
    async () => (await get(api.GET('/notifications', { params: { query: { all: true, limit: 8 } } }), 'notifications')).data ?? [],
    ['notification'],
  );
  const goals = useLive(
    async () => {
      const [g, w] = await Promise.all([
        get(api.GET('/goals', { params: { query: { limit: 100 } } }), 'goals'),
        get(api.GET('/workflows', { params: { query: { limit: 100 } } }), 'workflows'),
      ]);
      return { goals: g.data ?? [], workflows: w.data ?? [] };
    },
    ['goal_*', 'workflow_*'],
  );
  const convs = useLive(
    async () => (await get(api.GET('/conversations', { params: { query: { limit: 6 } } }), 'conversations')).data ?? [],
    ['turn_start', 'turn_end', 'session_created'],
  );

  const s = status.data;
  const waiting = (attention.data?.requests.length ?? 0) + (attention.data?.questions.length ?? 0);
  const activeGoals = (goals.data?.goals ?? []).filter((g) => g.status === 'active');
  const runningWf = (goals.data?.workflows ?? []).filter((w) => w.status === 'active');

  return (
    <Page title="Home">
      {status.error && <ErrorBox message={status.error} />}
      <div class={styles.grid}>
        <Card class={styles.tile} href="/system">
          <h2 class={styles.tileH}>
            <Icon name="system" size={15} /> Daemon
          </h2>
          {!s && !status.error && <Loading />}
          {s && (
            <dl class={styles.facts}>
              <dt>Status</dt>
              <dd data-ok={s.status === 'healthy'}>{s.status}</dd>
              <dt>Instance</dt>
              <dd>{s.instance_name || '—'}</dd>
              <dt>Model</dt>
              <dd class={styles.mono}>
                {s.model} · {s.provider}
              </dd>
              <dt>Uptime</dt>
              <dd>{s.uptime || '—'}</dd>
            </dl>
          )}
        </Card>

        <Card class={styles.tile} href="/processes">
          <h2 class={styles.tileH}>
            <Icon name="process" size={15} /> Processes
          </h2>
          {!procs.data && <Loading />}
          {procs.data && (
            <>
              <p class={styles.big}>
                {procs.data.list.filter((p) => processState(p) === 'running').length}
                <span class={styles.muted}> of {procs.data.max} running</span>
              </p>
              <ul class={styles.miniList}>
                {procs.data.list.slice(0, 4).map((p) => (
                  <li key={p.id}>
                    <a href={`/processes/${encodeURIComponent(p.id)}`}>{p.id}</a>
                    <Chip tone={processState(p) === 'running' ? 'ok' : processState(p) === 'failing' ? 'danger' : processState(p) === 'paused' ? 'warn' : 'muted'}>
                      {processState(p)}
                    </Chip>
                  </li>
                ))}
                {procs.data.list.length === 0 && <li class={styles.muted}>No processes.</li>}
              </ul>
            </>
          )}
        </Card>

        <Card class={styles.tile} href="/inbox">
          <h2 class={styles.tileH}>
            <Icon name="inbox" size={15} /> Needs you
          </h2>
          {!attention.data && <Loading />}
          {attention.data && (
            <>
              <p class={styles.big}>
                {waiting} <span class={styles.muted}>waiting</span>
              </p>
              <p class={styles.muted}>
                {attention.data.requests.length} capability request{attention.data.requests.length === 1 ? '' : 's'},{' '}
                {attention.data.questions.length} question{attention.data.questions.length === 1 ? '' : 's'}
              </p>
            </>
          )}
        </Card>

        <Card class={styles.tile} href="/inbox#notifications">
          <h2 class={styles.tileH}>
            <Icon name="bell" size={15} /> Notifications
          </h2>
          {!notifs.data && <Loading />}
          {notifs.data && (
            <>
              <p class={styles.big}>
                {(notifs.data ?? []).filter((n) => !n.seen).length} <span class={styles.muted}>unseen of {notifs.data.length}</span>
              </p>
              <ul class={styles.miniList}>
                {notifs.data.length === 0 && <li class={styles.muted}>None yet.</li>}
                {notifs.data.slice(0, 3).map((n) => (
                  <li key={n.id ?? n.created_at}>
                    <span class={styles.muted}>{n.created_at ? ago(n.created_at) : ''}</span> {n.message ?? ''}
                  </li>
                ))}
              </ul>
            </>
          )}
        </Card>

        <Card class={styles.tile} href="/conversations/goals">
          <h2 class={styles.tileH}>
            <Icon name="goal" size={15} /> Goals & workflows
          </h2>
          {!goals.data && <Loading />}
          {goals.data && (
            <>
              <p class={styles.big}>
                {activeGoals.length + runningWf.length}{' '}
                <span class={styles.muted}>
                  active ({activeGoals.length} goal{activeGoals.length === 1 ? '' : 's'}, {runningWf.length} workflow
                  {runningWf.length === 1 ? '' : 's'})
                </span>
              </p>
              <ul class={styles.miniList}>
                {[...activeGoals.map((g) => ({ key: `g:${g.id}`, text: g.description ?? g.id ?? '' })), ...runningWf.map((w) => ({ key: `w:${w.id}`, text: w.name ?? w.id ?? '' }))]
                  .slice(0, 4)
                  .map((x) => (
                    <li key={x.key}>{x.text}</li>
                  ))}
                {activeGoals.length + runningWf.length === 0 && <li class={styles.muted}>Nothing active.</li>}
              </ul>
            </>
          )}
        </Card>

        <Card class={styles.tile} href="/conversations">
          <h2 class={styles.tileH}>
            <Icon name="chat" size={15} /> Recent agents
          </h2>
          {!convs.data && <Loading />}
          {convs.data && (
            <ul class={styles.miniList}>
              {convs.data.length === 0 && <li class={styles.muted}>No conversations yet.</li>}
              {convs.data.map((c) => (
                <li key={c.id}>
                  <a href={`/conversations/${encodeURIComponent(c.id ?? '')}`}>{c.name || c.id}</a>
                  <span class={styles.muted}>{c.updated_at ? ago(c.updated_at) : ''}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </Page>
  );
}
