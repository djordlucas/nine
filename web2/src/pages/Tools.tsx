import { useRef, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { api, errorMessage, get, type Schemas } from '../api/client';
import { ago, bytes, duration } from '../format';
import { copyText } from '../clipboard';
import { useLive } from '../live';
import { argsTemplate, groupTools, kindLabels, parseArgs, type Tool } from '../tools';
import { Toggle } from '../components/Toggle';
import { Area } from '../components/Area';
import { ask } from '../components/Confirm';
import { Loading } from '../components/Loading';
import { ListHead, Split } from '../components/Split';
import { Blank } from '../components/Blank';
import split from '../components/Split.module.css';
import detail from '../components/Detail.module.css';
import styles from './Tools.module.css';
import { Json } from '../components/Json';
import { Icon } from '../components/Icon';

type Plugin = Schemas['PluginInfo'];
type GeneratedTool = Schemas['GeneratedToolMeta'];

/** Route for one generated Wasm tool's detail: the hash rides in the name slot. */
function wasmPath(hash: string): string {
  return `/builder/tools/wasm:${encodeURIComponent(hash)}`;
}

/** The hash when the name slot carries a generated Wasm tool, else undefined. */
function wasmHashOf(name: string | undefined): string | undefined {
  return name?.startsWith('wasm:') ? decodeURIComponent(name.slice(5)) : undefined;
}

async function loadGeneratedTools(): Promise<GeneratedTool[]> {
  return (await get(api.GET('/wasm-tools'), 'the generated tools')).data;
}

/**
 * The tool roster with provenance and dependencies, one tool's detail with a
 * direct call, versions and delete; and the plugins, with reload — now
 * Builder views at /builder/tools (adr/web-ui.md §5). A tool cannot be named
 * plugins: that path is the other view.
 */
function toolPath(name: string): string {
  return `/builder/tools/${encodeURIComponent(name)}`;
}

async function loadTools(): Promise<Tool[]> {
  return (await get(api.GET('/tools', { params: { query: { limit: 1000 } } }), 'tools')).data ?? [];
}

export function ToolsView({ name }: { name?: string }) {
  const [reloads, setReloads] = useState(0);
  const { data, error } = useLive(loadTools, [], reloads);
  const { data: generated, error: genError } = useLive(loadGeneratedTools, [], reloads);
  const wasmHash = wasmHashOf(name);
  return (
    <Split name="tools" noun="tools" open={!!name}>
      <ToolList tools={data} error={error} generated={generated ?? null} genError={genError} current={name} onReloaded={() => setReloads((n) => n + 1)} />
      <section class={split.pane} aria-label="Tool">
        {wasmHash ? (
          <GeneratedToolDetail key={wasmHash} hash={wasmHash} onChanged={() => setReloads((n) => n + 1)} />
        ) : name ? (
          <ToolDetail key={name} name={name} onChanged={() => setReloads((n) => n + 1)} />
        ) : (
          <Blank title="Tools">
            The roster of what running agents can call, with provenance and dependencies — plus the Wasm tools agents generated themselves. Pick one to inspect it, call it directly, or see its versions.
          </Blank>
        )}
      </section>
    </Split>
  );
}

function ToolList(props: { tools: Tool[] | null; error: string | null; generated: GeneratedTool[] | null; genError: string | null; current?: string; onReloaded: () => void }) {
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const reload = async () => {
    setBusy(true);
    setOutcome(null);
    const { data, error } = await api.POST('/tools/reload');
    setBusy(false);
    setOutcome(data ? (data.message ?? 'Reloaded.') : errorMessage(error, 'Could not reload the tools.'));
    props.onReloaded();
  };
  const groups = props.tools ? groupTools(props.tools, filter) : [];
  return (
    <nav class={split.list} aria-label="Tools">
      <ListHead>
        <input
          class="input"
          type="search"
          aria-label="Filter tools"
          placeholder="Filter tools"
          value={filter}
          onInput={(e) => setFilter(e.currentTarget.value)}
        />
        <button type="button" class={`${detail.action} ${detail.iconAction}`} disabled={busy} onClick={() => void reload()} aria-label="Reload" title="Reload the tools">
          <Icon name="reload" size={16} />
        </button>
      </ListHead>
      {outcome && (
        <p class="muted" role="status">
          {outcome}
        </p>
      )}
      {props.error && <p class="error">{props.error}</p>}
      {!props.tools && !props.error && <Loading />}
      {props.tools && groups.length === 0 && <p class="empty">No tool matches.</p>}
      {groups.map(([kind, tools]) => (
        <div key={kind} class={styles.group}>
          <h2 class={split.heading}>
            <span>{kindLabels[kind] ?? kind}</span>
            <span>{tools.length}</span>
          </h2>
          <ul>
            {tools.map((t) => (
              <li key={t.name}>
                <a href={toolPath(t.name ?? '')} class={split.row} aria-current={t.name === props.current ? 'page' : undefined}>
                  {t.loaded === false ? (
                    <span class={`${detail.badge} ${detail.failing}`}>failed</span>
                  ) : t.kind === 'plugin' && t.plugin ? (
                    <span class={detail.badge}>{t.plugin}</span>
                  ) : null}
                  <span class={`${split.name} ${t.loaded === false || t.kind === 'plugin' ? '' : styles.wide}`}>{t.name}</span>
                  {t.description && <span class={split.meta}>{t.description}</span>}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
      <div class={styles.group}>
        <h2 class={split.heading}>
          <span>Generated (Wasm)</span>
          <span>{props.generated?.length ?? 0}</span>
        </h2>
        {props.genError && <p class="error">{props.genError}</p>}
        {!props.generated && !props.genError && <Loading />}
        {props.generated && props.generated.length === 0 && <p class="empty">No agent has generated a Wasm tool yet.</p>}
        {props.generated && (
          <ul>
            {props.generated
              .filter((g) => {
                const f = filter.trim().toLowerCase();
                return !f || g.hash.toLowerCase().includes(f) || (g.author ?? '').toLowerCase().includes(f);
              })
              .map((g) => (
                <li key={g.hash}>
                  <a href={wasmPath(g.hash)} class={split.row} aria-current={`wasm:${g.hash}` === props.current ? 'page' : undefined}>
                    {g.revoked ? (
                      <span class={`${detail.badge} ${detail.failing}`}>revoked</span>
                    ) : (
                      <span class={detail.badge}>{g.format}</span>
                    )}
                    <span class={styles.wide}>
                      <code>{g.hash.slice(0, 12)}…</code>
                    </span>
                    <span class={split.meta}>
                      {g.runs} run{g.runs === 1 ? '' : 's'} · {bytes(g.size)}
                      {g.author ? ` · ${g.author}` : ''} · {ago(g.created_at)}
                    </span>
                  </a>
                </li>
              ))}
          </ul>
        )}
      </div>
    </nav>
  );
}

function ToolDetail({ name, onChanged }: { name: string; onChanged: () => void }) {
  const { route } = useLocation();
  const [deleted, setDeleted] = useState(0);
  const { data: t, error } = useLive(
    async () => {
      const { data, error: e, response } = await api.GET('/tools/{name}', { params: { path: { name } } });
      if (response.status === 404) return null;
      if (!data) throw new Error(errorMessage(e, 'Could not load the tool.'));
      return data;
    },
    [],
    deleted,
  );
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);

  if (error) return <p class="card error">{error}</p>;
  if (t === null) return <p class="empty">No tool {name}. It may have been deleted.</p>;
  if (!t) return <Loading />;
  // The shell plugin executes arbitrary commands, so the UI never offers a
  // direct call for its tools — agents call them with approval, and the
  // operator runs commands from the CLI on the host.
  const shellPlugin = t.plugin === 'shell';

  const remove = async () => {
    if (!(await ask({ title: `Delete ${name}?`, message: 'Its processes stop and it is gone from every session.', confirm: 'Delete', danger: true }))) return;
    const { data, error: e } = await api.DELETE('/tools/{name}', { params: { path: { name } } });
    if (data) {
      onChanged();
      setDeleted((n) => n + 1);
      route('/builder/tools');
      return;
    }
    setOutcome({ ok: false, text: errorMessage(e, 'Could not delete the tool.') });
  };

  return (
    <article class={`card ${detail.detail}`}>
      <header class={detail.head}>
        <a class={detail.back} href="/builder/tools" aria-label="All tools">
          ‹
        </a>
        <div class={detail.title}>
          <h2>{t.name}</h2>
          <span class="muted">{[kindLabels[t.kind ?? ''] ?? t.kind, t.plugin].filter(Boolean).join(' · ')}</span>
        </div>
        {t.generated && (
          <div class={detail.actions}>
            <button type="button" class={`${detail.action} ${detail.iconAction} ${detail.danger}`} onClick={() => void remove()} aria-label="Delete" title="Delete this tool">
              <Icon name="trash" size={16} />
            </button>
          </div>
        )}
      </header>
      {outcome && (
        <p class={outcome.ok ? detail.notice : 'error'} role="status">
          {outcome.text}
        </p>
      )}
      {t.loaded === false && <p class={`${detail.notice} error`}>It did not load. Fix it and reload the tools.</p>}
      {t.description && <p>{t.description}</p>}

      <dl class={detail.facts}>
        <dt>Capabilities</dt>
        <dd>
          {t.capabilities?.length ? (
            <ul class={styles.plain}>
              {t.capabilities.map((c) => (
                <li key={c}>
                  <code>{c}</code>
                </li>
              ))}
            </ul>
          ) : (
            'none'
          )}
        </dd>
        {t.deps?.length ? (
          <>
            <dt>Dependencies</dt>
            <dd>{t.deps.join(', ')}</dd>
          </>
        ) : null}
        {t.timeout && (
          <>
            <dt>Timeout</dt>
            <dd>{t.timeout}</dd>
          </>
        )}
        {t.manifest_path && (
          <>
            <dt>Manifest</dt>
            <dd>
              <code>{t.manifest_path}</code>
            </dd>
          </>
        )}
      </dl>

      {t.input_schema != null && (
        <details class={detail.section}>
          <summary>Arguments schema</summary>
          <Json value={t.input_schema} class={styles.code} />
        </details>
      )}
      {shellPlugin && (
        <p class={detail.notice} role="status">
          This tool runs arbitrary shell commands, so it cannot be called from the UI. Agents call it with approval; run commands yourself from the CLI on the host.
        </p>
      )}
      {t.loaded !== false && !shellPlugin && <Call name={name} schema={t.input_schema} sandboxed={t.kind === 'sandboxed' || t.kind === 'generated'} />}
      {t.generated && <Versions name={name} onRestored={onChanged} />}
    </article>
  );
}

function Call({ name, schema, sandboxed }: { name: string; schema: unknown; sandboxed: boolean }) {
  const [text, setText] = useState(() => argsTemplate(schema));
  const [live, setLive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string; ms?: number } | null>(null);
  const call = async (e: Event) => {
    e.preventDefault();
    const parsed = parseArgs(text);
    if ('error' in parsed) {
      setResult({ ok: false, text: parsed.error });
      return;
    }
    setBusy(true);
    setResult(null);
    const { data, error } = await api.POST('/tools/{name}/call', {
      params: { path: { name } },
      body: sandboxed ? { args: parsed.args, live_state: live } : { args: parsed.args },
    });
    setBusy(false);
    setResult(
      data
        ? { ok: data.success !== false, text: data.output ?? '', ms: data.duration_ms }
        : { ok: false, text: errorMessage(error, 'The call failed.') },
    );
  };
  return (
    <section class={detail.section} aria-labelledby="call-h">
      <h3 id="call-h">Call it</h3>
      <p class="muted">Runs the tool now, as the operator, with these arguments. No model is involved.</p>
      <form class={styles.call} onSubmit={(e) => void call(e)}>
        <Area
          class={`input ${styles.code}`}
          rows={5}
          max={360}
          aria-label="Arguments as JSON"
          spellcheck={false}
          value={text}
          onInput={(e) => setText(e.currentTarget.value)}
        />
        <div class={styles.callRow}>
          {sandboxed && (
            <Toggle on={live} onChange={setLive}>
              Use its real state (a call otherwise gets a throwaway one)
            </Toggle>
          )}
          <button type="submit" class="button" disabled={busy}>
            {busy ? 'Calling…' : 'Call'}
          </button>
        </div>
      </form>
      {result && (
        <div role="status" class={styles.result}>
          <p class={result.ok ? 'muted' : 'error'}>
            {result.ok ? 'Returned' : 'Failed'}
            {result.ms !== undefined ? ` in ${duration(result.ms)}` : ''}
          </p>
          {result.text && <Json value={result.text} class={styles.code} />}
        </div>
      )}
    </section>
  );
}

/** Copy button for a full tool hash (the list shows only the short form). */
function CopyHashButton({ hash }: { hash: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (await copyText(hash)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };
  return (
    <button type="button" class={`${detail.action} ${detail.iconAction}`} onClick={() => void copy()} aria-label="Copy hash" title={copied ? 'Copied' : 'Copy full hash'}>
      <Icon name='link' size={16} />
    </button>
  );
}

/**
 * One agent-generated Wasm tool (adr/wasm-agent-tools.md §6): metadata, the Go
 * source it was compiled from, a sandboxed test-run, and revoke.
 */
function GeneratedToolDetail({ hash, onChanged }: { hash: string; onChanged: () => void }) {
  const [reloads, setReloads] = useState(0);
  const { data: meta, error } = useLive(
    async () => {
      const { data, error: e, response } = await api.GET('/wasm-tools/{hash}', { params: { path: { hash } } });
      if (response.status === 404) return null;
      if (!data) throw new Error(errorMessage(e, 'Could not load the tool.'));
      return data;
    },
    [],
    reloads,
  );
  const { data: src } = useLive(async () => get(api.GET('/wasm-tools/{hash}/source', { params: { path: { hash } } }), 'its source'), [], reloads);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const [input, setInput] = useState('{}');
  const [run, setRun] = useState<{ busy: boolean; ok: boolean; text: string; truncated?: boolean } | null>(null);

  if (error) return <p class="card error">{error}</p>;
  if (meta === null) return <p class="empty">No generated tool {hash.slice(0, 12)}…. It may have been revoked or never stored.</p>;
  if (!meta) return <Loading />;

  const revoke = async () => {
    if (!(await ask({ title: `Revoke ${hash.slice(0, 12)}…?`, message: 'The tool is tombstoned: it stays stored but can no longer be pulled or run.', confirm: 'Revoke', danger: true }))) return;
    const { data, error: e } = await api.POST('/wasm-tools/{hash}/revoke', { params: { path: { hash } } });
    if (data) {
      onChanged();
      setReloads((n) => n + 1);
      return;
    }
    setOutcome({ ok: false, text: errorMessage(e, 'Could not revoke the tool.') });
  };

  const runTool = async (e: Event) => {
    e.preventDefault();
    setRun({ busy: true, ok: true, text: '' });
    const { data, error: e2 } = await api.POST('/wasm-tools/{hash}/run', { params: { path: { hash } }, body: { input } });
    setRun(data ? { busy: false, ok: true, text: data.output, truncated: data.truncated } : { busy: false, ok: false, text: errorMessage(e2, 'The run failed.') });
    onChanged();
  };

  return (
    <article class={`card ${detail.detail}`}>
      <header class={detail.head}>
        <a class={detail.back} href="/builder/tools" aria-label="All tools">
          ‹
        </a>
        <div class={detail.title}>
          <h2>
            <code>{meta.hash.slice(0, 12)}…</code>
          </h2>
          <span class="muted">Generated Wasm tool{meta.revoked ? ' · revoked' : ''}</span>
        </div>
        <div class={detail.actions}>
          <CopyHashButton hash={meta.hash} />
          {!meta.revoked && (
            <button type="button" class={`${detail.action} ${detail.iconAction} ${detail.danger}`} onClick={() => void revoke()} aria-label="Revoke" title="Revoke this tool">
              <Icon name="trash" size={16} />
            </button>
          )}
        </div>
      </header>
      {outcome && (
        <p class={outcome.ok ? detail.notice : 'error'} role="status">
          {outcome.text}
        </p>
      )}
      {meta.revoked && (
        <p class={detail.notice} role="status">
          Revoked: the entry is tombstoned and can no longer be pulled or run.
        </p>
      )}

      <dl class={detail.facts}>
        <dt>Hash</dt>
        <dd>
          <code>{meta.hash}</code>
        </dd>
        <dt>Format</dt>
        <dd>{meta.format}</dd>
        <dt>Size</dt>
        <dd>{bytes(meta.size)}</dd>
        <dt>Author</dt>
        <dd>{meta.author || 'unknown'}</dd>
        <dt>Created</dt>
        <dd>
          {ago(meta.created_at)} ({new Date(meta.created_at).toLocaleString()})
        </dd>
        <dt>Runs</dt>
        <dd>{meta.runs}</dd>
      </dl>

      {src && (
        <details class={detail.section} open>
          <summary>Source</summary>
          <pre class={`${styles.code} ${styles.source}`}>{src.source}</pre>
        </details>
      )}

      {!meta.revoked && (
        <section class={detail.section} aria-labelledby="wasm-run-h">
          <h3 id="wasm-run-h">Run test</h3>
          <p class="muted">Runs the tool once in a sandboxed wasm-runner, as the operator. Tool→tool calls are limited to a read-only set and your live grants; the run is journaled.</p>
          <form class={styles.call} onSubmit={(e) => void runTool(e)}>
            <Area
              class={`input ${styles.code}`}
              rows={3}
              max={360}
              aria-label="Run input as JSON"
              spellcheck={false}
              value={input}
              onInput={(e) => setInput(e.currentTarget.value)}
            />
            <div class={styles.callRow}>
              <button type="submit" class="button" disabled={run?.busy}>
                {run?.busy ? 'Running…' : 'Run'}
              </button>
            </div>
          </form>
          {run && !run.busy && (
            <div role="status" class={styles.result}>
              <p class={run.ok ? 'muted' : 'error'}>
                {run.ok ? 'Returned' : 'Failed'}
                {run.truncated ? ' (output capped at 64 KB server-side)' : ''}
              </p>
              {run.text && <pre class={`${styles.code} ${styles.source}`}>{run.text}</pre>}
            </div>
          )}
        </section>
      )}
    </article>
  );
}

function Versions({ name, onRestored }: { name: string; onRestored: () => void }) {
  const [restored, setRestored] = useState(0);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const { data, error } = useLive(
    async () => get(api.GET('/tools/{name}/versions', { params: { path: { name } } }), 'its versions'),
    [],
    restored,
  );
  const restore = async (version: number) => {
    if (!(await ask({ title: `Restore version ${version} of ${name}?`, message: 'It becomes current again. A process it runs restarts on it.', confirm: 'Restore' }))) return;
    const { data: done, error: e } = await api.POST('/tools/{name}/versions/{version}/restore', {
      params: { path: { name, version } },
    });
    setOutcome(done ? { ok: true, text: done.message ?? `Restored version ${version}.` } : { ok: false, text: errorMessage(e, 'Could not restore it.') });
    setRestored((n) => n + 1);
    onRestored();
  };
  return (
    <section class={detail.section} aria-labelledby="versions-h">
      <h3 id="versions-h">Versions</h3>
      {error && <p class="error">{error}</p>}
      {outcome && (
        <p class={outcome.ok ? 'muted' : 'error'} role="status">
          {outcome.text}
        </p>
      )}
      {data && (
        <>
          <p>
            Version {data.version}
            {data.written_by ? `, written by ${data.written_by}` : ''}
            {data.probation ? ' — on probation: rolled back if it fails before it first succeeds' : ''}.
          </p>
          {data.previous.length === 0 && <p class="empty">No earlier versions are kept.</p>}
          {data.previous.length > 0 && (
            <ul class={styles.versions}>
              {data.previous.map((v) => (
                <li key={v.version}>
                  <span>
                    Version {v.version}
                    <span class="muted">
                      {' '}
                      · {new Date(v.written_at).toLocaleString()}
                      {v.written_by ? ` · ${v.written_by}` : ''}
                      {v.lines ? ` · ${v.lines} lines` : ''}
                    </span>
                  </span>
                  <button type="button" class={detail.action} onClick={() => void restore(v.version)}>
                    Restore
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

export function PluginsView() {
  const [reloads, setReloads] = useState(0);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const { data, error } = useLive(
    async () => (await get(api.GET('/plugins', { params: { query: { limit: 1000 } } }), 'plugins')).data ?? [],
    [],
    reloads,
  );
  const reload = async () => {
    setBusy(true);
    setOutcome(null);
    const { data: done, error: e } = await api.POST('/plugins/reload');
    setBusy(false);
    setOutcome(done ? 'Plugins reloaded.' : errorMessage(e, 'Could not reload the plugins.'));
    setReloads((n) => n + 1);
  };
  // Install a plugin into the running daemon (adr/agents-concept.md A7): the
  // picked files — one <name>.toml manifest plus its entrypoint — go up base64,
  // land in the user dir, and load on the spot.
  const install = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setBusy(true);
    setOutcome(null);
    const body: Record<string, string> = {};
    for (const f of Array.from(files)) {
      const buf = new Uint8Array(await f.arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      body[f.name] = btoa(bin);
    }
    const { data: done, error: e } = await api.POST('/plugins/install', { body: { files: body } });
    setBusy(false);
    setOutcome(done ? `Installed: ${done.message ?? 'ok'}` : errorMessage(e, 'Could not install the plugin.'));
    setReloads((n) => n + 1);
  };
  return (
    <section class={`card ${detail.detail}`} aria-label="Plugins">
      <header class={detail.head}>
        <div class={detail.title}>
          <h2>Plugins</h2>
          <span class="muted">
            {data
              ? `${data.length} plugin${data.length === 1 ? '' : 's'} · ${data.filter((p) => p.loaded && !p.disabled).length} loaded`
              : 'Programs that serve tools. Reloading re-reads the plugin directories.'}
          </span>
        </div>
        <div class={detail.actions}>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              void install((e.target as HTMLInputElement).files);
              (e.target as HTMLInputElement).value = '';
            }}
          />
          <button type="button" class={`${detail.action} ${detail.secondary}`} disabled={busy} onClick={() => fileInput.current?.click()} title="Install a plugin from its files (one .toml manifest plus its entrypoint)">
            Install
          </button>
          <button type="button" class={`${detail.action} ${detail.iconAction}`} disabled={busy} onClick={() => void reload()} aria-label="Reload" title="Reload the plugins">
            <Icon name="reload" size={16} />
          </button>
        </div>
      </header>
      {outcome && (
        <p class="muted" role="status">
          {outcome}
        </p>
      )}
      {error && <p class="error">{error}</p>}
      {!data && !error && <Loading />}
      {data && data.length === 0 && <p class="empty">No plugins.</p>}
      {data && data.length > 0 && (
        <ul class={styles.plugins}>
          {data.map((p: Plugin) => (
            <li key={p.name}>
              <div class={styles.pluginHead}>
                <span class={`${detail.badge} ${p.disabled || p.loaded ? '' : detail.failing}`}>
                  {p.disabled ? 'disabled' : p.loaded ? 'loaded' : 'failed'}
                </span>
                <strong>{p.name}</strong>
                <span class="muted">{p.source}</span>
              </div>
              {p.error && <p class="error">{p.error}</p>}
              {p.tools && p.tools.length > 0 && (
                <p class={styles.pluginTools}>
                  {p.tools.map((t, i) => (
                    <span key={t}>
                      {i > 0 && ', '}
                      <a href={toolPath(t)}>{t}</a>
                    </span>
                  ))}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
