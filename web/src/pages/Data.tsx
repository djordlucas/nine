import { useEffect, useState } from 'preact/hooks';
import { useLocation, useRoute } from 'preact-iso';
import { api, errorMessage, get, type Schemas } from '../api/client';
import { useLive } from '../live';
import { asText, cell, crumbs, dirHref, fieldValue, fileHref, join, MAX_EDIT_BYTES, parent, version } from '../data';
import { bytes } from '../system';
import { ago, num } from '../format';
import type { IconName } from '../sections';
import { Toggle } from '../components/Toggle';
import { Area } from '../components/Area';
import { ask } from '../components/Confirm';
import { Loading } from '../components/Loading';
import { ErrorBox } from '../components/ErrorBox';
import { ListHead, Split } from '../components/Split';
import split from '../components/Split.module.css';
import detail from '../components/Detail.module.css';
import { param } from './Processes';
import tabs from '../components/Tabs.module.css';
import tools from './Tools.module.css';
import styles from './Data.module.css';
import { Icon } from '../components/Icon';
import { Markdown } from '../markdown';

type Entry = Schemas['WorkspaceEntry'];
type Table = Schemas['DatabaseTable'];
type RunResult = Schemas['DatabaseRunResult'];

const views = [
  { path: '/data/files', label: 'Files' },
  { path: '/data/database', label: 'Database' },
  { path: '/data/sql', label: 'SQL' },
  { path: '/data/self-model', label: 'Self-model' },
  { path: '/data/memory', label: 'Memory' },
];

/**
 * Data (adr/web-ui.md §10): the workspace's files and the database processes
 * keep their records in, to read and change. Nine's own state, the store and
 * the workspace's .nine/, is not reachable from here.
 */
export function Data() {
  const { path, query } = useLocation();
  const { params } = useRoute();
  const view = views.find((v) => path === v.path || path.startsWith(v.path + '/'))?.path ?? '/data/files';
  return (
    <div class={tabs.section}>
      <nav class={tabs.views} aria-label="Data views">
        {views.map((v) => (
          <a key={v.path} href={v.path} class={tabs.view} aria-current={v.path === view ? 'page' : undefined}>
            {v.label}
          </a>
        ))}
      </nav>
      {view === '/data/files' && <Files file={query.file} dir={query.file !== undefined ? parent(query.file) : (query.dir ?? '')} />}
      {view === '/data/database' && <Database table={param(params.table as string | undefined)} />}
      {view === '/data/sql' && <Sql />}
      {view === '/data/self-model' && <SelfModel />}
      {view === '/data/memory' && <Memory memoryKey={query.key} />}
    </div>
  );
}

// Files

type Kind = 'all' | 'dir' | 'file' | 'db';
type Sort = 'name' | 'newest' | 'largest';

const KINDS: { value: Kind; label: string; icon?: IconName }[] = [
  { value: 'all', label: 'All' },
  { value: 'dir', label: 'Folders', icon: 'folder' },
  { value: 'file', label: 'Files', icon: 'file' },
  { value: 'db', label: 'Databases', icon: 'data' },
];

/** The entry's kind; nine's listing has no sqlite flag, so databases are by extension. */
const kindOf = (e: { name: string; dir?: boolean }): Exclude<Kind, 'all'> =>
  e.dir ? 'dir' : /\.(db|sqlite3?|db3)$/i.test(e.name) ? 'db' : 'file';

const isImage = (name: string) => /\.(png|jpe?g|gif|webp|svg|avif)$/i.test(name);
const isMarkdown = (name: string) => /\.md$/i.test(name);

function Files({ dir, file }: { dir: string; file?: string }) {
  const { route } = useLocation();
  const [changed, setChanged] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState<Kind>('all');
  const [sort, setSort] = useState<Sort>('name');
  const [dragging, setDragging] = useState(false);
  const reload = () => setChanged((n) => n + 1);
  const [retries, setRetries] = useState(0);
  const { data, error: loadError } = useLive(
    async () => get(api.GET('/workspace/files', { params: { query: { path: dir } } }), 'the directory'),
    [],
    `${dir}#${changed}#${retries}`,
  );

  const put = async (path: string, body: Blob | string, ifVersion?: string) => {
    const { data: e, error: err } = await api.PUT('/workspace/file', {
      params: { query: { path }, header: ifVersion ? { 'If-Match': `"${ifVersion}"` } : {} },
      body: body as unknown as string,
      bodySerializer: (b: unknown) => b as BodyInit,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    if (!e) throw new Error(errorMessage(err, `Could not write ${path}.`));
    return e;
  };

  const newFile = async () => {
    const name = prompt('New file name (a path such as notes/today.md makes its directories):');
    if (!name?.trim()) return;
    const path = join(dir, name);
    if (data?.entries.some((e) => e.path === path)) {
      setError(`${path} already exists.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await put(path, '');
      reload();
      route(fileHref(path));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    const existing = new Set(data?.entries.map((e) => e.name));
    const replaced = [...files].filter((f) => existing.has(f.name)).map((f) => f.name);
    if (replaced.length && !(await ask({ title: `Replace ${replaced.join(', ')}?`, message: 'The current version goes to the trash.', confirm: 'Replace' }))) return;
    setBusy(true);
    setError(null);
    try {
      for (const f of files) await put(join(dir, f.name), f);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      reload();
    }
  };

  async function removeDir(path: string) {
    setBusy(true);
    const { data: e, error: err } = await api.DELETE('/workspace/file', { params: { query: { path } } });
    setBusy(false);
    if (!e) {
      setError(errorMessage(err, `Could not delete ${path}.`));
      return;
    }
    route(dirHref(parent(path)));
  }

  // An open file takes the whole width (five's workspace layout).
  if (file !== undefined) {
    return (
      <section class={styles.filePane} aria-label="File">
        <FileDetail key={`${file}#${changed}`} path={file} put={put} onChanged={reload} />
      </section>
    );
  }

  const all = data?.entries ?? [];
  const needle = search.trim().toLowerCase();
  const shown = all
    .filter((e) => (kind === 'all' || kindOf(e) === kind) && (!needle || e.name.toLowerCase().includes(needle)))
    .sort((a, b) => {
      // Folders first, then by the chosen order.
      if (!!a.dir !== !!b.dir) return a.dir ? -1 : 1;
      if (sort === 'newest') return Date.parse(b.modified) - Date.parse(a.modified);
      if (sort === 'largest') return (b.dir ? 0 : b.bytes ?? 0) - (a.dir ? 0 : a.bytes ?? 0);
      return a.name.localeCompare(b.name);
    });
  const counts: Record<Kind, number> = { all: all.length, dir: 0, file: 0, db: 0 };
  for (const e of all) counts[kindOf(e)]++;

  return (
    <section
      class={`${styles.browser} ${dragging ? styles.dragging : ''}`}
      aria-label="Files"
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        void upload(e.dataTransfer?.files ?? null).then(() => reload());
      }}
    >
      <div class={styles.toolbar}>
        <ol class={styles.crumbs} aria-label="Directory">
          {crumbs(dir).map((c) => (
            <li key={c.path}>
              <a href={dirHref(c.path)} aria-current={c.path === dir ? 'page' : undefined}>
                {c.name}
              </a>
            </li>
          ))}
        </ol>
        <div class={styles.actions}>
          <button type="button" class="buttonSecondary" disabled={busy} onClick={() => void newFile()}>
            <Icon name="plus" size={16} />
            New file
          </button>
          <label class={`buttonSecondary ${styles.upload}`}>
            <Icon name="upload" size={16} />
            Upload
            <input
              type="file"
              aria-label="Upload"
              multiple
              disabled={busy}
              onChange={(e) => {
                const input = e.currentTarget;
                void upload(input.files).then(() => (input.value = ''));
              }}
            />
          </label>
          {dir !== '' && data?.entries.length === 0 && (
            <button type="button" class="buttonDanger" disabled={busy} onClick={() => void removeDir(dir)}>
              <Icon name="trash" size={16} />
              Delete directory
            </button>
          )}
        </div>
      </div>

      <div class={styles.filters}>
        <label class={styles.search}>
          <Icon name="search" size={16} />
          <input
            type="search"
            placeholder="Search this directory"
            value={search}
            aria-label="Search by name"
            onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
          />
        </label>
        <div class={styles.kinds} role="group" aria-label="Show">
          {KINDS.map((k) => (
            <button
              key={k.value}
              type="button"
              class={styles.kindButton}
              aria-pressed={kind === k.value}
              onClick={() => setKind(k.value)}
            >
              {k.icon && <Icon name={k.icon} size={14} />}
              {k.label}
              <span class={styles.kindCount}>{counts[k.value]}</span>
            </button>
          ))}
        </div>
        <label class={styles.sort}>
          Sort
          <select value={sort} onChange={(e) => setSort((e.target as HTMLSelectElement).value as Sort)}>
            <option value="name">Name</option>
            <option value="newest">Newest</option>
            <option value="largest">Largest</option>
          </select>
        </label>
      </div>

      {dragging && (
        <div class={styles.dropHint} aria-hidden="true">
          <Icon name="upload" size={28} />
          <span>Drop files to upload into {dir === '' ? 'the workspace root' : dir}</span>
        </div>
      )}
      {(error || loadError) && <ErrorBox message={error || loadError || 'Could not load this directory.'} onRetry={() => setRetries((n) => n + 1)} />}
      {!data && !loadError && <Loading />}
      {data && data.entries.length === 0 && <p class="empty">This directory is empty.</p>}
      {data && all.length > 0 && shown.length === 0 && <p class="muted">Nothing here matches.</p>}
      {shown.length > 0 && (
        <ul class={styles.cards}>
          {shown.map((e) => {
            const k = kindOf(e);
            return (
              <li key={e.path}>
                <a href={e.dir ? dirHref(e.path) : fileHref(e.path)} class={styles.fileCard} data-kind={k} title={e.name}>
                  <span class={styles.fileIcon}>
                    <Icon name={k === 'dir' ? 'folder' : k === 'db' ? 'data' : isImage(e.name) ? 'image' : 'file'} size={22} />
                  </span>
                  <span class={styles.fileName}>{e.name}</span>
                  <span class={styles.fileMeta} title={new Date(e.modified).toLocaleString()}>
                    {k === 'dir' ? 'folder' : bytes(e.bytes)} · {ago(e.modified)}
                  </span>
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

interface Loaded {
  text: string | null;
  size: number;
  version?: string;
  modified: string | null;
  /** Object URL for a binary preview (images); revoked on unmount/reload. */
  previewUrl?: string;
  /** True when only the head of the file was decoded (too large to edit). */
  truncated?: boolean;
}

function FileDetail(props: {
  path: string;
  put: (path: string, body: string, ifVersion?: string) => Promise<Entry>;
  onChanged: () => void;
}) {
  const { route } = useLocation();
  const { path } = props;
  const [draft, setDraft] = useState<string | null>(null);
  const [saved, setSaved] = useState<Loaded | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { data: loaded, error: loadError } = useLive(async (): Promise<Loaded | 'missing'> => {
    const r = await api.GET('/workspace/file', { params: { query: { path } }, parseAs: 'arrayBuffer' });
    if (r.response.status === 404) return 'missing';
    if (r.data === undefined) throw new Error(errorMessage(r.error, `Could not read ${path}.`));
    const buf = r.data as unknown as ArrayBuffer;
    const name = path.split('/').pop() ?? '';
    // Over the edit cap, still decode the head so the file can be read.
    const head = buf.byteLength > MAX_EDIT_BYTES ? buf.slice(0, MAX_EDIT_BYTES) : buf;
    return {
      text: asText(head),
      truncated: buf.byteLength > MAX_EDIT_BYTES,
      size: buf.byteLength,
      version: version(r.response.headers.get('ETag')),
      modified: r.response.headers.get('Last-Modified'),
      previewUrl: isImage(name) ? URL.createObjectURL(new Blob([buf])) : undefined,
    };
  }, []);
  // Revoke the preview URL when the file view changes or unmounts.
  useEffect(() => () => {
    if (loaded && loaded !== 'missing' && loaded.previewUrl) URL.revokeObjectURL(loaded.previewUrl);
  }, [loaded]);
  const file = saved ?? loaded;
  const name = path.split('/').pop() ?? '';
  const [mode, setMode] = useState<'edit' | 'preview'>('edit');
  const canPreview = file !== null && file !== 'missing' && (file.previewUrl !== undefined || (file.text !== null && isMarkdown(name)));
  const download = `/api/v1/workspace/file?path=${encodeURIComponent(path)}&download=true`;

  if (loadError) return <p class="card error">{loadError}</p>;
  if (file === 'missing') return <p class="empty">No file {path}.</p>;
  if (file === null) return <Loading />;

  const dirty = !file.truncated && draft !== null && draft !== file.text;
  const save = async () => {
    if (draft === null) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const e = await props.put(path, draft, file.version);
      setSaved({ text: draft, size: e.bytes, version: e.version, modified: e.modified });
      setDraft(null);
      setNotice(e.trashed ? 'Saved. The previous version is in the trash.' : 'Saved.');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!(await ask({ title: `Delete ${path}?`, message: "It goes to the trash, where the agent's restore_file can bring it back.", confirm: 'Delete', danger: true }))) return;
    setBusy(true);
    const { data: e, error: err } = await api.DELETE('/workspace/file', {
      params: { query: { path }, header: file.version ? { 'If-Match': `"${file.version}"` } : {} },
    });
    setBusy(false);
    if (!e) {
      setError(errorMessage(err, `Could not delete ${path}.`));
      return;
    }
    props.onChanged();
    route(dirHref(parent(path)));
  };

  return (
    <article class={`card ${detail.detail}`}>
      <header class={detail.head}>
        <a class={`${detail.back} ${detail.backShown}`} href={dirHref(parent(path))} aria-label="The directory">
          ‹
        </a>
        <div class={detail.title}>
          <h2>{name}</h2>
          <span class="muted">
            {[path, bytes(file.size), file.modified ? new Date(file.modified).toLocaleString() : '']
              .filter(Boolean)
              .join(' · ')}
          </span>
        </div>
        <div class={detail.actions}>
          {canPreview && file.text !== null && (
            <div class={styles.viewToggle} role="group" aria-label="View">
              <button type="button" class={styles.viewButton} aria-pressed={mode === 'edit'} onClick={() => setMode('edit')}>
                Edit
              </button>
              <button type="button" class={styles.viewButton} aria-pressed={mode === 'preview'} onClick={() => setMode('preview')}>
                Preview
              </button>
            </div>
          )}
          {file.text !== null && !file.truncated && mode === 'edit' && (
            <>
              {dirty && (
                <span class="muted" role="status">
                  Unsaved changes
                </span>
              )}
              <button type="button" class={`${detail.action} ${detail.primary}`} disabled={busy || !dirty} onClick={() => void save()} title="Save (Ctrl/⌘+S)">
                Save
              </button>
            </>
          )}
          <a class={`${detail.action} ${detail.iconAction} ${styles.linkButton}`} href={download} download={name} aria-label="Download" title="Download">
            <Icon name="download" size={16} />
          </a>
          <button type="button" class={`${detail.action} ${detail.iconAction} ${detail.danger}`} disabled={busy} onClick={() => void remove()} aria-label="Delete" title="Delete this file">
            <Icon name="trash" size={16} />
          </button>
        </div>
      </header>
      {error && (
        <p class="error" role="alert">
          {error}
          {error.includes('changed since') && ' Copy your changes, then reload the file to see the new version.'}
        </p>
      )}
      {notice && <p class={detail.notice}>{notice}</p>}
      {file.previewUrl ? (
        <figure class={styles.imagePreview}>
          <img src={file.previewUrl} alt={name} />
          <figcaption class="muted">
            {name} · {bytes(file.size)} — images are previewed, not edited here. Upload a new version from its directory to
            replace it.
          </figcaption>
        </figure>
      ) : file.text !== null ? (
        file.truncated ? (
          <div class={`card ${styles.preview}`} aria-label={`First part of ${name}`}>
            <p class="muted">
              Showing the first {bytes(MAX_EDIT_BYTES)} of {bytes(file.size)} — too large to edit here. Download it to see the
              rest.
            </p>
            <pre class={styles.headPreview}>{file.text}</pre>
          </div>
        ) : mode === 'preview' ? (
          <div class={`card ${styles.preview}`} aria-label={`Preview of ${name}`}>
            <Markdown text={draft ?? file.text} />
          </div>
        ) : (
          <Area
            class={styles.editor}
            aria-label={`Contents of ${name}`}
            spellcheck={false}
            value={draft ?? file.text}
            onInput={(e) => setDraft(e.currentTarget.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 's') {
                e.preventDefault();
                if (dirty && !busy) void save();
              }
            }}
          />
        )
      ) : (
        <p class="muted">
          {file.size > MAX_EDIT_BYTES ? `Over ${bytes(MAX_EDIT_BYTES)}, too large to edit here.` : 'Not a text file.'} Download it
          to open it, or upload a new version in its directory.
        </p>
      )}
    </article>
  );
}

// Database

function tableHref(name: string): string {
  return `/data/database/${encodeURIComponent(name)}`;
}

function Database({ table }: { table?: string }) {
  const [changed, setChanged] = useState(0);
  const [filter, setFilter] = useState('');
  const { data, error } = useLive(
    async () => (await get(api.GET('/database/tables'), 'the tables')).tables,
    ['sql_write'],
    changed,
  );
  const f = filter.trim().toLowerCase();
  const shown = (data ?? []).filter((t) => !f || t.name.toLowerCase().includes(f));
  return (
    <Split name="tables" noun="tables" open={!!table}>
      <nav class={split.list} aria-label="Tables">
        <ListHead>
          <input class="input" type="search" aria-label="Filter tables" placeholder="Filter tables" value={filter} onInput={(e) => setFilter(e.currentTarget.value)} />
          {data && (
            <span class="muted">
              {shown.length} of {data.length}
            </span>
          )}
        </ListHead>
        {error && <p class="error">{error}</p>}
        {!data && !error && <Loading />}
        {data && data.length === 0 && <p class="empty">No tables yet. Processes create them; so can the SQL view.</p>}
        {data && data.length > 0 && shown.length === 0 && <p class="empty">No table matches.</p>}
        {shown.length > 0 && (
          <ul>
            {shown.map((t) => (
              <li key={t.name}>
                <a href={tableHref(t.name)} class={split.row} aria-current={t.name === table ? 'page' : undefined}>
                  <span class={detail.badge}>{t.kind}</span>
                  <span class={split.name}>{t.name}</span>
                  <span class={split.meta}>
                    {num(t.rows)} rows · {num(t.columns.length)} columns
                  </span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </nav>
      <section class={split.pane} aria-label="Table">
        {table ? (
          data ? (
            <TableDetail key={table} table={data.find((t) => t.name === table)} name={table} onChanged={() => setChanged((n) => n + 1)} />
          ) : (
            <Loading />
          )
        ) : (
          <p class="empty">
            The database processes keep their records in. Choose a table to read and edit its rows.
          </p>
        )}
      </section>
    </Split>
  );
}

const PAGE = 100;

/** The row form's target: a row by its rowid, or a new row. */
type Editing = { rowid: number; values: unknown[] } | { rowid: null } | null;

function TableDetail({ table, name, onChanged }: { table?: Table; name: string; onChanged: () => void }) {
  const [offset, setOffset] = useState(0);
  const [editing, setEditing] = useState<Editing>(null);
  const [changed, setChanged] = useState(0);
  const { data, error } = useLive(
    async () =>
      get(
        api.GET('/database/tables/{table}/rows', { params: { path: { table: name }, query: { offset, limit: PAGE } } }),
        'the rows',
      ),
    ['sql_write'],
    `${offset}#${changed}`,
  );
  if (!table) return <p class="empty">No table {name}.</p>;
  const editable = table.rowid;
  const done = () => {
    setEditing(null);
    setChanged((n) => n + 1);
    onChanged();
  };
  return (
    <article class={`card ${detail.detail}`}>
      <header class={detail.head}>
        <a class={detail.back} href="/data/database" aria-label="All tables">
          ‹
        </a>
        <div class={detail.title}>
          <h2>{table.name}</h2>
          <span class="muted">
            {table.kind} · {table.rows} rows
          </span>
        </div>
        {table.kind === 'table' && (
          <div class={detail.actions}>
            <button type="button" class={`${detail.action} ${detail.iconAction} ${detail.primary}`} onClick={() => setEditing({ rowid: null })} aria-label="Add row" title="Add row">
              <Icon name="plus" size={16} />
            </button>
          </div>
        )}
      </header>
      {!editable && (
        <p class="muted">
          {table.kind === 'view' ? 'A view shows rows other tables hold.' : 'This table has no rowid, so its rows are changed with a statement.'} Use
          the <a href="/data/sql">SQL</a> view to change it.
        </p>
      )}
      {editing && <RowForm key={editing.rowid ?? 'new'} table={table} editing={editing} onDone={done} onCancel={() => setEditing(null)} />}
      {error && <p class="error">{error}</p>}
      {!data && !error && <Loading />}
      {data && (
        <>
          <Grid
            columns={data.columns}
            rows={data.rows}
            label={`Rows of ${table.name}`}
            onRow={
              editable && data.rowids
                ? (i) => setEditing({ rowid: data.rowids![i], values: data.rows[i] })
                : undefined
            }
          />
          <div class={styles.pager}>
            <button type="button" class={`${detail.action} ${detail.iconAction}`} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))} aria-label="Previous" title="Previous page">
              <Icon name="prev" size={16} />
            </button>
            <span class="muted">
              {data.total === 0 ? 'No rows' : `${offset + 1}–${offset + data.rows.length} of ${data.total}`}
            </span>
            <button type="button" class={`${detail.action} ${detail.iconAction}`} disabled={offset + PAGE >= data.total} onClick={() => setOffset(offset + PAGE)} aria-label="Next" title="Next page">
              <Icon name="next" size={16} />
            </button>
          </div>
        </>
      )}
    </article>
  );
}

function RowForm(props: { table: Table; editing: NonNullable<Editing>; onDone: () => void; onCancel: () => void }) {
  const { table, editing } = props;
  const existing = editing.rowid !== null ? (editing as { values: unknown[] }).values : null;
  const initial = table.columns.map((_, i) => (existing ? existing[i] : undefined));
  const [texts, setTexts] = useState(initial.map((v) => (v === null || v === undefined ? '' : cell(v))));
  const [nulls, setNulls] = useState(initial.map((v) => existing !== null && v === null));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const values = () => {
    const out: Record<string, unknown> = {};
    table.columns.forEach((c, i) => {
      const touched = existing ? texts[i] !== (initial[i] === null ? '' : cell(initial[i])) || nulls[i] !== (initial[i] === null) : texts[i] !== '' || nulls[i];
      if (touched) out[c.name] = fieldValue(texts[i], nulls[i], c.type);
    });
    return out;
  };
  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const body = { values: values() };
    const r =
      editing.rowid === null
        ? await api.POST('/database/tables/{table}/rows', { params: { path: { table: table.name } }, body })
        : Object.keys(body.values).length === 0
          ? { data: {} as RunResult, error: undefined }
          : await api.PATCH('/database/tables/{table}/rows/{rowid}', {
              params: { path: { table: table.name, rowid: editing.rowid } },
              body,
            });
    setBusy(false);
    if (!r.data) {
      setError(errorMessage(r.error, 'The change was refused.'));
      return;
    }
    props.onDone();
  };
  const remove = async () => {
    if (editing.rowid === null || !(await ask({ title: `Delete row ${editing.rowid} of ${table.name}?`, message: 'This cannot be undone.', confirm: 'Delete', danger: true }))) return;
    setBusy(true);
    const { data, error: err } = await api.DELETE('/database/tables/{table}/rows/{rowid}', {
      params: { path: { table: table.name, rowid: editing.rowid } },
    });
    setBusy(false);
    if (!data) {
      setError(errorMessage(err, 'Could not delete the row.'));
      return;
    }
    props.onDone();
  };

  return (
    <form class={styles.form} onSubmit={(e) => void submit(e)} aria-label={editing.rowid === null ? 'New row' : `Row ${editing.rowid}`}>
      <h3>{editing.rowid === null ? 'New row' : `Row ${editing.rowid}`}</h3>
      {table.columns.map((c, i) => (
        <div key={c.name} class={styles.field}>
          <label for={`col-${i}`}>
            {c.name} <span class="muted">{[c.type, c.pk ? 'key' : '', c.not_null ? 'required' : ''].filter(Boolean).join(' · ')}</span>
          </label>
          <Area
            id={`col-${i}`}
            class="input"
            rows={1}
            max={200}
            disabled={nulls[i]}
            placeholder={editing.rowid === null ? (c.default ? `default ${c.default}` : c.pk ? 'automatic' : '') : ''}
            value={texts[i]}
            onInput={(e) => setTexts(texts.map((t, j) => (j === i ? e.currentTarget.value : t)))}
          />
          <Toggle on={nulls[i]} onChange={(on) => setNulls(nulls.map((n, j) => (j === i ? on : n)))} title={`Store NULL in ${c.name}`}>
            NULL
          </Toggle>
        </div>
      ))}
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      <div class={detail.actions}>
        <button type="submit" class={`${detail.action} ${detail.primary}`} disabled={busy}>
          {editing.rowid === null ? 'Insert' : 'Save'}
        </button>
        <button type="button" class={`${detail.action} ${detail.secondary}`} disabled={busy} onClick={props.onCancel}>
          Cancel
        </button>
        {editing.rowid !== null && (
          <button type="button" class={`${detail.action} ${detail.iconAction} ${detail.danger}`} disabled={busy} onClick={() => void remove()} aria-label="Delete row" title="Delete row">
            <Icon name="trash" size={16} />
          </button>
        )}
      </div>
    </form>
  );
}

function Grid(props: { columns: string[]; rows: unknown[][]; label: string; onRow?: (i: number) => void }) {
  if (props.rows.length === 0) return null;
  return (
    <div class={styles.gridWrap}>
      <table class={styles.grid} aria-label={props.label}>
        <thead>
          <tr>
            {props.columns.map((c, i) => (
              <th key={i} scope="col">
                {c}
              </th>
            ))}
            {props.onRow && <th scope="col" aria-label="Edit" />}
          </tr>
        </thead>
        <tbody>
          {props.rows.map((r, i) => (
            <tr key={i}>
              {r.map((v, j) => (
                <td key={j} class={v === null ? styles.null : undefined} title={cell(v)}>
                  {cell(v)}
                </td>
              ))}
              {props.onRow && (
                <td>
                  <button type="button" class={styles.edit} onClick={() => props.onRow!(i)}>
                    Edit
                  </button>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// SQL

function Sql() {
  const [sql, setSql] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (e: Event) => {
    e.preventDefault();
    const stmt = sql.trim();
    if (!stmt) return;
    // A write from the browser is as sharp as a shell command: ask first,
    // showing the statement. Reads run straight away.
    if (!/^(select|pragma|explain)\b/i.test(stmt)) {
      const shown = stmt.length > 300 ? `${stmt.slice(0, 300)}…` : stmt;
      if (!(await ask({ title: 'Run a write statement?', message: shown, confirm: 'Run it', danger: true }))) return;
    }
    setBusy(true);
    setError(null);
    const { data, error: err } = await api.POST('/database/sql', { body: { sql } });
    setBusy(false);
    setResult(data ?? null);
    if (!data) setError(errorMessage(err, 'The statement was refused.'));
  };
  return (
    <section class={`card ${detail.detail}`} aria-labelledby="sql-h">
      <h2 id="sql-h" class={styles.title}>
        Run a statement
      </h2>
      <p class="muted">
        One statement on the database. A read shows its rows; a write runs under the rules a process's program follows: no
        ATTACH, transactions, temporary objects or pragmas beyond table introspection.
      </p>
      <form class={styles.sql} onSubmit={(e) => void run(e)}>
        <Area
          class={styles.editor}
          max={400}
          aria-label="Statement"
          spellcheck={false}
          placeholder="SELECT * FROM …"
          value={sql}
          onInput={(e) => setSql(e.currentTarget.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') void run(e);
          }}
        />
        <div class={detail.actions}>
          <button type="submit" class={`${detail.action} ${detail.primary}`} disabled={busy || !sql.trim()}>
            Run
          </button>
        </div>
      </form>
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      {result && result.write && (
        <p class={detail.notice} role="status">
          {result.changes} {result.changes === 1 ? 'row' : 'rows'} changed
          {result.last_insert_rowid ? `; last inserted rowid ${result.last_insert_rowid}` : ''}.
        </p>
      )}
      {result && !result.write && (
        <>
          <p class="muted" role="status">
            {result.rows.length} {result.rows.length === 1 ? 'row' : 'rows'}
            {result.truncated ? ', the first 1000 shown' : ''}.
          </p>
          <Grid columns={result.columns} rows={result.rows} label="Result" />
        </>
      )}
    </section>
  );
}

/**
 * What Nine holds about itself, as every turn's self-model block carries it.
 * Read-only: it is the agent's own, changed by reflection and its memory_set.
 */
function SelfModel() {
  const { data, error } = useLive(async () => (await get(api.GET('/self-model'), 'the self-model')).entries, ['turn_end']);
  return (
    <section class={`card ${styles.self}`} aria-labelledby="self-h">
      <h2 id="self-h">Self-model</h2>
      <p class="muted">
        What Nine holds about itself, in the <code>self/</code> keys every turn shows the model. Reflection and Nine's own
        memory writes change it; it is read-only here.
      </p>
      {error && <p class="error">{error}</p>}
      {!data && !error && <Loading />}
      {data && data.length === 0 && <p class="empty">Nothing yet. The first start seeds an identity, and reflection adds to it.</p>}
      {data?.map((e) => (
        <section key={e.key} class={styles.selfKey} aria-label={e.key}>
          <h3>
            <code>{e.key}</code>
          </h3>
          <Markdown text={e.value} />
        </section>
      ))}
    </section>
  );
}

/**
 * The key-value memory the agent reads and writes with memory_get and
 * memory_set: every key, then one key's value. Read-only.
 */
function Memory({ memoryKey }: { memoryKey?: string }) {
  const [filter, setFilter] = useState('');
  const { data, error } = useLive(async () => (await get(api.GET('/memory'), 'the memory')).entries, ['turn_end']);
  const f = filter.trim().toLowerCase();
  const shown = (data ?? []).filter((e) => !f || e.key.toLowerCase().includes(f));
  return (
    <Split name="memory" noun="memory keys" open={memoryKey !== undefined}>
      <nav class={split.list} aria-label="Memory keys">
        <ListHead>
          <input
            class="input"
            type="search"
            aria-label="Filter memory keys"
            placeholder="Filter keys"
            value={filter}
            onInput={(e) => setFilter(e.currentTarget.value)}
          />
        </ListHead>
        {error && <p class="error">{error}</p>}
        {!data && !error && <Loading />}
        {data && shown.length === 0 && <p class="empty">{data.length ? 'No key matches.' : 'Nothing in memory yet.'}</p>}
        {shown.length > 0 && (
          <ul>
            {shown.map((e) => (
              <li key={e.key}>
                <a href={memoryHref(e.key)} class={split.row} aria-current={e.key === memoryKey ? 'page' : undefined}>
                  <span class={`${split.name} ${tools.wide}`}>{e.key}</span>
                  <span class={split.meta}>{[bytes(e.bytes), e.updated_at].filter(Boolean).join(' · ')}</span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </nav>
      <section class={split.pane} aria-label="Memory key">
        {memoryKey !== undefined ? (
          <MemoryValue key={memoryKey} memoryKey={memoryKey} />
        ) : (
          <p class="empty">
            What Nine keeps in its key-value memory. Choose a key to read its value, or{' '}
            <a href="/builder/data">edit keys in the Builder</a>.
          </p>
        )}
      </section>
    </Split>
  );
}

function memoryHref(key: string): string {
  return `/data/memory?key=${encodeURIComponent(key)}`;
}

function MemoryValue({ memoryKey }: { memoryKey: string }) {
  const { data, error } = useLive(
    async () => {
      const { data: v, error: e, response } = await api.GET('/memory/value', { params: { query: { key: memoryKey } } });
      if (response.status === 404) return null;
      if (!v) throw new Error(errorMessage(e, 'Could not read the key.'));
      return v;
    },
    ['turn_end'],
  );
  if (error) return <p class="card error">{error}</p>;
  if (data === null) return <p class="empty">No key {memoryKey}. It may have been deleted.</p>;
  if (!data) return <Loading />;
  return (
    <article class={`card ${detail.detail}`}>
      <header class={detail.head}>
        <a class={detail.back} href="/data/memory" aria-label="All memory keys">
          ‹
        </a>
        <div class={detail.title}>
          <h2>
            <code>{data.key}</code>
          </h2>
          <span class="muted">{bytes(new TextEncoder().encode(data.value).length)}</span>
        </div>
        <div class={detail.actions}>
          <a class={`${detail.action} ${detail.secondary}`} href={`/builder/data?key=${encodeURIComponent(data.key)}`}>
            Edit in Builder
          </a>
        </div>
      </header>
      <pre class={styles.memoryValue}>{data.value}</pre>
    </article>
  );
}
