import { useState } from 'preact/hooks';
import { useLocation, useRoute } from 'preact-iso';
import { api, errorMessage, get, type Schemas } from '../api/client';
import { attentionEvents, loadAttention } from '../inbox';
import { num } from '../format';
import { useLive } from '../live';
import { Markdown } from '../markdown';
import { docLink, topicPath, type DocKind } from '../system';
import { ask } from '../components/Confirm';
import { Loading } from '../components/Loading';
import { ErrorBox } from '../components/ErrorBox';
import { copyText } from '../clipboard';
import { Blank } from '../components/Blank';
import { ListHead, Split } from '../components/Split';
import split from '../components/Split.module.css';
import detail from '../components/Detail.module.css';
import { param } from './Processes';
import { SectionNav } from '../components/Page';
import layout from '../components/layout.module.css';
import tools from './Tools.module.css';
import styles from './System.module.css';
import { Toml } from '../components/Json';
import { Icon } from '../components/Icon';
import { Field, controlClass } from '../components/Field';
import { setTheme, theme, type Theme } from '../theme';

type Session = Schemas['SessionInfo'];

const views = [
  { path: '/system', label: 'Overview' },
  { path: '/system/config', label: 'Config' },
  { path: '/system/ui', label: 'UI' },
  { path: '/system/sessions', label: 'Sessions' },
  { path: '/system/reflections', label: 'Reflections' },
  { path: '/system/docs', label: 'Docs' },
  { path: '/system/spec', label: 'Spec' },
];

/**
 * System (adr/web-ui.md §5): the daemon's status and a backup to download;
 * every session, reflections, and the documentation and specification the
 * build embeds; and the operations only the CLI performs.
 */
export function System() {
  const { path } = useLocation();
  const { params } = useRoute();
  const id = param(params.id as string | undefined);
  const view = views.slice(1).find((v) => path === v.path || path.startsWith(v.path + '/'))?.path ?? '/system';
  return (
    <div class={layout.section}>
      <SectionNav views={views} current={view} label="System views" />
      {view === '/system' && <Overview />}
      {view === '/system/config' && <ConfigView />}
      {view === '/system/ui' && <UiView />}
      {view === '/system/sessions' && <SessionsView id={id} />}
      {view === '/system/reflections' && <Reflections />}
      {view === '/system/docs' && <DocsView kind="docs" topic={id} />}
      {view === '/system/spec' && <DocsView kind="spec" topic={id} />}
    </div>
  );
}

/**
 * UI settings (System › UI): the theme picker — system, light, dark. The
 * choice persists in localStorage and applies at once (theme.ts effect).
 */
function UiView() {
  const current = theme.value;
  const options: { value: Theme; label: string; hint: string }[] = [
    { value: 'system', label: 'System', hint: 'follow the OS preference' },
    { value: 'light', label: 'Light', hint: 'paper background' },
    { value: 'dark', label: 'Dark', hint: 'console background' },
  ];
  return (
    <section class={`card ${styles.config}`} aria-labelledby="ui-h">
      <header class={detail.head}>
        <div class={detail.title}>
          <h2 id="ui-h" class={styles.title}>
            UI settings
          </h2>
        </div>
      </header>
      <Field label="Theme" hint="Applied immediately and remembered on this browser.">
        <div class={styles.themeRow} role="radiogroup" aria-label="Theme">
          {options.map((o) => (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={current === o.value}
              class={styles.themeOpt}
              data-active={current === o.value || undefined}
              onClick={() => setTheme(o.value)}
            >
              <Icon name="theme" size={16} />
              <span class={styles.themeLabel}>{o.label}</span>
              <span class="muted">{o.hint}</span>
            </button>
          ))}
        </div>
      </Field>
    </section>
  );
}

/**
 * The configuration the daemon runs with, as it reports it: the settings that
 * are set, credentials hidden. Read-only; editing is for a later version.
 */
function ConfigView() {
  const { data, error } = useLive(async () => (await get(api.GET('/config'), 'the configuration')).toml, []);
  return (
    <section class={`card ${styles.config}`} aria-labelledby="config-h">
      <header class={detail.head}>
        <div class={detail.title}>
          <h2 id="config-h" class={styles.title}>
            Configuration
          </h2>
        </div>
        <div class={detail.actions}>
          <button
            type="button"
            class={`${detail.action} ${detail.iconAction}`}
            aria-label="Copy the TOML"
            title="Copy the TOML"
            disabled={!data}
            onClick={() => data && void copyText(data)}
          >
            <Icon name="link" size={16} />
          </button>
        </div>
      </header>
      <p class="muted">
        What the daemon runs with: its config file, then the <code>NINE_*</code> environment variables. Only what is
        set is shown; everything else takes its default. Keys and tokens are hidden. Changing a setting means editing
        the file and restarting Nine.
      </p>
      {error && <p class="error">{error}</p>}
      {!data && !error && <Loading />}
      {data && <Toml text={data} class={styles.toml} />}
    </section>
  );
}

function Overview() {
  const [retries, setRetries] = useState(0);
  const { data, error } = useLive(async () => get(api.GET('/status'), 'the daemon status'), ['process_*', 'standing_*'], retries);
  const { data: attention } = useLive(loadAttention, attentionEvents);
  const waiting = attention ? attention.requests.length + attention.questions.length : 0;
  const stats = data
    ? [
        { label: 'Uptime', value: data.uptime ?? '—' },
        { label: 'Active sessions', value: String(data.active_sessions ?? 0), href: '/system/sessions' },
        { label: 'Tools', value: String(data.tools?.length ?? 0), href: '/builder/tools' },
        { label: 'Events kept', value: String(data.memory?.events_count ?? 0), href: '/journal' },
      ]
    : [];
  return (
    <div class={styles.overview}>
      {stats.length > 0 && (
        <ul class={styles.stats} aria-label="At a glance">
          {stats.map((s) => (
            <li key={s.label} class={`card ${styles.stat}`}>
              <span class={styles.statValue}>{s.href ? <a href={s.href}>{s.value}</a> : s.value}</span>
              <span class="muted">{s.label}</span>
            </li>
          ))}
        </ul>
      )}
      {waiting > 0 && (
        <p class={`card ${styles.needsYou}`} role="status">
          <Icon name="inbox" size={16} />
          <span>
            <strong>{waiting}</strong> thing{waiting === 1 ? '' : 's'} need{waiting === 1 ? 's' : ''} you in the{' '}
            <a href="/inbox">Inbox</a>.
          </span>
        </p>
      )}
      <section class={`card ${detail.detail}`} aria-labelledby="daemon-h">
        <h2 id="daemon-h" class={styles.title}>
          Daemon
        </h2>
        {error && <ErrorBox message={error} onRetry={() => setRetries((n) => n + 1)} />}
        {!data && !error && <Loading />}
        {data && (
          <dl class={`${detail.facts} ${styles.facts}`}>
            <dt>Status</dt>
            <dd>{data.status ?? '—'}</dd>
            {data.instance_name && (
              <>
                <dt>Instance</dt>
                <dd>{data.instance_name}</dd>
              </>
            )}
            <dt>Version</dt>
            <dd>{data.version ?? '—'}</dd>
            <dt>Uptime</dt>
            <dd>{data.uptime ?? '—'}</dd>
            {data.model && (
              <>
                <dt>Model</dt>
                <dd>
                  {data.model}
                  {data.provider ? ` · ${data.provider}` : ''}
                </dd>
              </>
            )}
            <dt>Active sessions</dt>
            <dd>
              <a href="/system/sessions">{data.active_sessions ?? 0}</a>
            </dd>
            {data.max_running !== undefined && (
              <>
                <dt>Processes at once</dt>
                <dd>up to {data.max_running}</dd>
              </>
            )}
            <dt>Tools</dt>
            <dd>
              <a href="/builder/tools">{data.tools?.length ?? 0}</a>
            </dd>
            <dt>Plugins</dt>
            <dd>
              <a href="/builder/tools/plugins">{data.plugins?.length ?? 0}</a>
            </dd>
            <dt>Store</dt>
            <dd>
              <a href="/journal">
                {num(data.memory?.events_count)} events · {num(data.memory?.memories_count)} memory · {num(data.memory?.workflows_count)} workflows
              </a>
            </dd>
          </dl>
        )}
        <p class="muted">
          Plugins and skills are under <a href="/builder/tools/plugins">Builder</a>.
        </p>
      </section>

      <section class={`card ${detail.detail}`} aria-labelledby="backup-h">
        <h2 id="backup-h" class={styles.title}>
          Backup
        </h2>
        <p>
          A consistent snapshot, written while Nine runs: one tar holding the registry database and every agent's own
          database, each vacuumed into its own file. The workspace archive also holds the files the store refers to, so
          the two stay in step.
        </p>
        <div class={detail.actions}>
          <a class={`${detail.action} ${detail.primary} ${styles.linkButton}`} href="/api/v1/backup" download>
            Download the store (.tar.gz)
          </a>
          <a class={`${detail.action} ${styles.linkButton}`} href="/api/v1/backup?with=workspace" download>
            With the workspace (.tar.gz)
          </a>
        </div>
      </section>

      <section class={`card ${detail.detail}`} aria-labelledby="cli-h">
        <h2 id="cli-h" class={styles.title}>
          In the CLI only
        </h2>
        <p class="muted">These need the machine Nine runs on (adr/web-ui.md §4).</p>
        <dl class={`${detail.facts} ${detail.factsStacked}`}>
          <dt>
            <code>nine restore &lt;snapshot&gt;</code>
          </dt>
          <dd>Puts a backup back. The daemon must be stopped first, since it replaces the store this page reads.</dd>
          <dt>
            <code>nine daemon</code>, <code>nine api serve</code>
          </dt>
          <dd>Start the processes that serve this page.</dd>
          <dt>
            <code>nine tool|plugin|skills validate &lt;path&gt;</code>
          </dt>
          <dd>Check a tool, plugin or skill on disk before it is installed.</dd>
        </dl>
      </section>
    </div>
  );
}

/** Seconds as a short age. */
function age(seconds: number): string {
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86400)} d ago`;
}

function sessionPath(id: string): string {
  return `/system/sessions/${encodeURIComponent(id)}`;
}

function SessionsView({ id }: { id?: string }) {
  const [deleted, setDeleted] = useState(0);
  const { data, error } = useLive(
    async () => {
      const list = (await get(api.GET('/sessions', { params: { query: { limit: 1000 } } }), 'sessions')).data ?? [];
      return [...list].sort((a, b) => a.age_seconds - b.age_seconds);
    },
    ['turn_end', 'process_*', 'standing_*'],
    deleted,
  );
  const [filter, setFilter] = useState('');
  const f = filter.trim().toLowerCase();
  const shown = (data ?? []).filter((s) => !f || `${s.id} ${s.name ?? ''} ${s.status}`.toLowerCase().includes(f));
  return (
    <Split name="sessions" noun="sessions" open={!!id}>
      <nav class={split.list} aria-label="Sessions">
        <ListHead>
          <input
            class={controlClass}
            type="search"
            aria-label="Filter sessions"
            placeholder="Filter sessions"
            value={filter}
            onInput={(e) => setFilter(e.currentTarget.value)}
          />
          {data && (
            <span class="muted">
              {data.length} session{data.length === 1 ? '' : 's'}
            </span>
          )}
        </ListHead>
        {error && <p class="error">{error}</p>}
        {!data && !error && <Loading />}
        {data && shown.length === 0 && <p class="empty">No session matches.</p>}
        {shown.length > 0 && (
          <ul>
            {shown.map((s) => (
              <li key={s.id}>
                <a href={sessionPath(s.id)} class={split.row} aria-current={s.id === id ? 'page' : undefined}>
                  <span class={detail.badge}>{s.status}</span>
                  <span class={split.name}>{s.name || s.id}</span>
                  <span class={split.meta}>
                    {[age(s.age_seconds), `${num(s.events)} events`, s.attached ? 'attached' : '', s.protected ? 'kept' : '']
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </nav>
      <section class={split.pane} aria-label="Session">
        {id ? (
          <SessionDetail key={id} id={id} session={data?.find((s) => s.id === id)} loaded={!!data} onDeleted={() => setDeleted((n) => n + 1)} />
        ) : (
          <Blank title="Sessions">
            Every session Nine holds, process sessions included. Choose one to see what it is, and what deleting it would remove.
          </Blank>
        )}
      </section>
    </Split>
  );
}

function SessionDetail(props: { id: string; session?: Session; loaded: boolean; onDeleted: () => void }) {
  const { route } = useLocation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const s = props.session;
  if (!s) return <p class="card muted">{props.loaded ? `No session ${props.id}.` : 'Loading…'}</p>;
  const remove = async () => {
    const ok = await ask({
      title: `Delete ${s.name || s.id}?`,
      message: `Its transcript, its ${num(s.events)} journal events, its notifications, tool state and jobs go. This cannot be undone. Ending a session instead keeps all of it.`,
      confirm: 'Delete',
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    const { data, error: e } = await api.DELETE('/sessions/{id}', { params: { path: { id: s.id } } });
    setBusy(false);
    if (!data) {
      setError(errorMessage(e, 'Could not delete the session.'));
      return;
    }
    props.onDeleted();
    route('/system/sessions');
  };
  const isProcess = s.id.includes(':');
  return (
    <article class={`card ${detail.detail}`}>
      <header class={detail.head}>
        <a class={detail.back} href="/system/sessions" aria-label="All sessions">
          ‹
        </a>
        <div class={detail.title}>
          <h2>{s.name || s.id}</h2>
          <span class="muted">{s.status}</span>
        </div>
        <div class={detail.actions}>
          <button type="button" class={`${detail.action} ${detail.iconAction} ${detail.danger}`} disabled={busy} onClick={() => void remove()} aria-label="Delete" title="Delete this session">
            <Icon name="trash" size={16} />
          </button>
        </div>
      </header>
      {error && <p class="error">{error}</p>}
      <dl class={detail.facts}>
        <dt>Id</dt>
        <dd>
          <code>{s.id}</code>
          <button type="button" class={styles.copyId} aria-label="Copy id" title="Copy id" onClick={() => void copyText(s.id)}>
            <Icon name="link" size={13} />
          </button>
        </dd>
        <dt>Last active</dt>
        <dd>{age(s.age_seconds)}</dd>
        <dt>Journal</dt>
        <dd>{num(s.events)} events</dd>
        <dt>Attached</dt>
        <dd>{s.attached ? 'yes' : 'no'}</dd>
        <dt>Retention</dt>
        <dd>{s.protected ? 'kept: it has an active goal or session plan' : 'removed once it passes [daemon] session_retention_days'}</dd>
      </dl>
      <p class={detail.actions}>
        {isProcess ? (
          <a class={`button ${detail.primary}`} href={`/processes/${encodeURIComponent(s.id)}`}>
            Open its process
          </a>
        ) : (
          <a class={`button ${detail.primary}`} href={`/conversations/${encodeURIComponent(s.id)}`}>
            Open the conversation
          </a>
        )}
      </p>
    </article>
  );
}

function Reflections() {
  // Per-agent: the view opens on ?agent=<id> (the chat header's Reflections
  // button links here); there is no daemon-global self-reflection anymore.
  const { query } = useLocation();
  const initial = typeof query.agent === 'string' ? query.agent : '';
  const [agent, setAgent] = useState(initial);
  const [asked, setAsked] = useState(initial);
  // Known sessions, as suggestions for the reflecting-session field.
  const { data: sessions } = useLive(async () => (await get(api.GET('/sessions', { params: { query: { limit: 1000 } } }), 'sessions')).data ?? [], []);
  const askedFor = asked.trim();
  const { data, error } = useLive(
    async () => {
      // No agent asked for: don't query — the daemon's own self-reflection
      // is gone, so an empty agent must not fall back to it.
      if (!askedFor) return null;
      const r = await get(api.GET('/reflections', { params: { query: { agent: askedFor } } }), 'reflections');
      return { agent: r.agent, items: [...r.data].reverse() };
    },
    ['turn_end'],
    askedFor,
  );
  return (
    <section class={`card ${detail.detail}`} aria-labelledby="reflections-h">
      <header class={detail.head}>
        <h2 id="reflections-h" class={styles.title}>
          Reflections
        </h2>
      </header>
      <p class="muted">What an agent's reflection turns concluded, newest first. Reflection is per agent — each reflects in its own session; pick one.</p>
      <form
        class={styles.agent}
        onSubmit={(e) => {
          e.preventDefault();
          setAsked(agent.trim());
        }}
      >
        <input class={controlClass} aria-label="Reflecting agent" list="reflection-sessions" placeholder="agent or session id" value={agent} onInput={(e) => setAgent(e.currentTarget.value)} />
        <datalist id="reflection-sessions">
          {(sessions ?? []).map((x) => (
            <option key={x.id} value={x.id}>
              {x.name || x.id}
            </option>
          ))}
        </datalist>
        <button type="submit" class="button">
          Show
        </button>
      </form>
      {error && <p class="error">{error}</p>}
      {!askedFor && <p class="empty">Pick an agent or session above — reflections are per agent; there is no daemon-wide one.</p>}
      {askedFor && !data && !error && <Loading />}
      {data && data.items.length === 0 && <p class="empty">No reflections for {data.agent} yet.</p>}
      {data && data.items.length > 0 && (
        <ol class={styles.reflections}>
          {data.items.map((r, i) => (
            <li key={i}>
              <time class="muted" dateTime={r.at}>
                {new Date(r.at).toLocaleString()}
              </time>
              <Markdown text={r.text} class={styles.prose} />
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

async function loadTopics(): Promise<{ docs: string[]; spec: string[] }> {
  const [d, s] = await Promise.all([get(api.GET('/docs'), 'the docs'), get(api.GET('/spec'), 'the spec')]);
  return { docs: [...d.topics].sort(), spec: [...s.topics].sort() };
}

function DocsView({ kind, topic }: { kind: DocKind; topic?: string }) {
  const { data: topics, error } = useLive(loadTopics, []);
  const [filter, setFilter] = useState('');
  const list = (topics?.[kind] ?? []).filter((t) => !filter || t.toLowerCase().includes(filter.trim().toLowerCase()));
  const label = kind === 'docs' ? 'Docs' : 'Spec';
  return (
    <Split name={kind} noun="topics" open={!!topic}>
      <nav class={split.list} aria-label={`${label} topics`}>
        <ListHead>
          <input
            class={controlClass}
            type="search"
            aria-label={`Filter ${label.toLowerCase()} topics`}
            placeholder="Filter topics"
            value={filter}
            onInput={(e) => setFilter(e.currentTarget.value)}
          />
          {topics && (
            <span class="muted">
              {topics[kind].length} topic{topics[kind].length === 1 ? '' : 's'}
            </span>
          )}
        </ListHead>
        {error && <p class="error">{error}</p>}
        {!topics && !error && <Loading />}
        {topics && list.length === 0 && <p class="empty">No topic matches.</p>}
        {list.length > 0 && (
          <ul>
            {list.map((t) => (
              <li key={t}>
                <a href={topicPath(kind, t)} class={split.row} aria-current={t === topic ? 'page' : undefined}>
                  <span class={`${split.name} ${tools.wide}`}>{t}</span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </nav>
      <section class={split.pane} aria-label="Topic">
        {topic && topics ? (
          <Topic key={`${kind}/${topic}`} kind={kind} topic={topic} topics={topics} />
        ) : (
          <Blank title={label}>{kind === 'docs' ? 'The documentation this build of Nine embeds. Pick a topic.' : 'The specification this build of Nine implements. Pick a topic.'}</Blank>
        )}
      </section>
    </Split>
  );
}

function Topic({ kind, topic, topics }: { kind: DocKind; topic: string; topics: { docs: string[]; spec: string[] } }) {
  const { data, error } = useLive(async () => {
    const r =
      kind === 'docs'
        ? await api.GET('/docs/{topic}', { params: { path: { topic } } })
        : await api.GET('/spec/{topic}', { params: { path: { topic } } });
    if (r.response.status === 404) return null;
    if (!r.data) throw new Error(errorMessage(r.error, 'Could not load the topic.'));
    return r.data.content;
  }, []);
  if (error) return <p class="card error">{error}</p>;
  if (data === null) return <p class="empty">No topic {topic}.</p>;
  if (data === undefined) return <Loading />;
  return (
    <article class={`card ${styles.doc}`}>
      <a class={detail.back} href={`/system/${kind}`} aria-label="All topics">
        ‹
      </a>
      <Markdown text={data} class={styles.prose} link={(href) => docLink(kind, href, topics)} />
    </article>
  );
}
