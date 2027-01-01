import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { api, errorMessage, get, type Schemas } from '../api/client';
import { ConversationSocket, type SocketState } from '../api/socket';
import { BoardPanel } from './Board';
import { answered, apply, empty, fromHistory, pendingQuestions, reconcile, sent, type Chat as ChatState, type Item } from '../chat';
import { shortId } from '../journal';
import { Markdown } from '../markdown';
import { ago } from '../format';
import styles from './Chat.module.css';
import { Json } from '../components/Json';
import { Icon } from '../components/Icon';
import { fit } from '../components/Area';
import { ask } from '../components/Confirm';
import { Loading } from '../components/Loading';
import { ErrorBox } from '../components/ErrorBox';
import { copyText } from '../clipboard';
import { TurnDetail } from '../components/TurnDetail';
import detail from '../components/Detail.module.css';

/** The most history entries the API returns in one page. */
const HISTORY_PAGE = 1000;

/** The transcript's newest HISTORY_PAGE entries, and how many there are in all. */
async function loadHistory(id: string): Promise<{ items: Schemas['HistoryEntry'][]; total: number }> {
  const first = await get(
    api.GET('/conversations/{id}/history', { params: { path: { id }, query: { limit: HISTORY_PAGE } } }),
    'the transcript',
  );
  const total = first.pagination?.total ?? 0;
  if (total <= HISTORY_PAGE) return { items: first.data ?? [], total };
  const last = await get(
    api.GET('/conversations/{id}/history', {
      params: { path: { id }, query: { limit: HISTORY_PAGE, offset: total - HISTORY_PAGE } },
    }),
    'the transcript',
  );
  return { items: last.data ?? [], total };
}

/**
 * One conversation: its transcript, then each turn live over its WebSocket,
 * whoever started it. Send a turn, answer the session's questions, cancel a
 * running turn.
 */
/**
 * One session's chat. readOnly watches it without taking part: a process's
 * session, which its process drives, has no message box, rename or controls
 * beyond the context.
 */
export function Chat({
  id,
  onRenamed,
  readOnly,
  hasBoard,
  boardOpen,
  onToggleBoard,
}: {
  id: string;
  onRenamed?: () => void;
  readOnly?: boolean;
  hasBoard?: boolean;
  boardOpen?: boolean;
  onToggleBoard?: () => void;
}) {
  const { route } = useLocation();
  const [info, setInfo] = useState<Schemas['ConversationInfo'] | null>(null);
  const [missing, setMissing] = useState(false);
  // A sub-agent's session is reaped once it finishes: the conversation is 404
  // but its journaled history remains, shown read-only.
  const [reaped, setReaped] = useState(false);
  // A reaped sub-agent's activity is watch-only, like a process session's.
  const ro = readOnly || reaped;
  const [chat, setChat] = useState<ChatState>(empty);
  const current = useRef(chat);
  current.current = chat;
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sock, setSock] = useState<SocketState>('connecting');
  const [panel, setPanel] = useState(false);
  // The composer's control buttons live in the header now; their state lives
  // here so the header buttons and the composer share it.
  const [think, setThink] = useState(false);
  const [attachments, setAttachments] = useState<string[]>([]);
  const [attaching, setAttaching] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  // Attach a file: upload it into the workspace and name it in the message, so
  // the agent can read it with its file tools.
  const attach = async (files: FileList | null) => {
    if (!files?.length) return;
    setAttaching(true);
    setFormError(null);
    try {
      for (const f of files) {
        const path = `uploads/${Date.now()}-${f.name.replace(/[^\w.\-]+/g, '_')}`;
        const { error: err } = await api.PUT('/workspace/file', {
          params: { query: { path } },
          body: f as unknown as string,
          bodySerializer: (b: unknown) => b as BodyInit,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
        if (err) throw new Error(errorMessage(err, `Could not upload ${f.name}.`));
        setAttachments((a) => [...a, path]);
      }
      requestAnimationFrame(() => {
        if (area.current) fit(area.current, MAX_INPUT);
      });
    } catch (e) {
      setFormError((e as Error).message);
    } finally {
      setAttaching(false);
    }
  };
  // History paging: the newest page is in the chat; older pages render above it.
  const [historyTotal, setHistoryTotal] = useState(0);
  const [loadedCount, setLoadedCount] = useState(0);
  const [earlier, setEarlier] = useState<Schemas['HistoryEntry'][]>([]);
  // Whether the view is pinned to the bottom; a button brings it back.
  const [stuck, setStuck] = useState(true);
  // The model that answers and its provider, from the daemon's status; empty
  // until they are known.
  const [llm, setLlm] = useState({ model: '', provider: '' });
  useEffect(() => {
    api.GET('/status').then(
      ({ data }) => setLlm({ model: data?.model ?? '', provider: data?.provider ?? '' }),
      () => undefined,
    );
  }, []);
  // How full the session's context is before any turn reports it.
  const [contextNow, setContextNow] = useState<{ used: number; budget: number } | undefined>();
  const socket = useRef<ConversationSocket | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const menuRef = useRef<HTMLDetailsElement>(null);
  const closeMenu = () => {
    if (menuRef.current) menuRef.current.open = false;
  };
  const stick = useRef(true);

  // Reads of the transcript that came back without the latest turn, in a row.
  const behind = useRef(0);
  const load = useCallback(async () => {
    try {
      const [{ items: history, total }, questions] = await Promise.all([
        loadHistory(id),
        get(api.GET('/questions'), 'questions'),
      ]);
      setHistoryTotal(total);
      setLoadedCount(history.length);
      // Merged against the chat as it is now, not in a state updater: Preact
      // runs those later, and whether to read again is decided here.
      const merged = reconcile(fromHistory(history), current.current.items);
      for (const q of pendingQuestions(questions.data, id)) {
        if (!merged.items.some((i) => i.kind === 'question' && i.id === q.id)) merged.items.push(q);
      }
      setChat((c) => ({ ...c, items: merged.items }));
      setLoadError(null);
      // The journal lags the turn by a moment; read again until it has it.
      if (!merged.complete && behind.current < 5) {
        behind.current++;
        setTimeout(() => void loadRef.current(), 300 * behind.current);
      } else {
        behind.current = 0;
      }
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, [id]);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    let alive = true;
    let s: ConversationSocket | null = null;
    const refreshInfo = async () => {
      const { data: d } = await api.GET('/conversations/{id}', { params: { path: { id } } });
      if (alive && d) setInfo(d);
      // Until a turn reports its context use, the bar shows what the next
      // call would take.
      const { data: c } = await api.GET('/conversations/{id}/context', { params: { path: { id } } });
      const report = c?.context as unknown as ContextReport | undefined;
      if (alive && report?.budget) setContextNow({ used: report.used ?? 0, budget: report.budget });
    };
    // The socket opens only once the conversation is known to exist: a
    // handshake for a missing one is refused, and the browser reports that as
    // an error of the page's own.
    void api.GET('/conversations/{id}', { params: { path: { id } } }).then(({ data, response }) => {
      if (!alive) return;
      if (response.status === 404) {
        // Not a live conversation: a finished sub-agent still has its history.
        // A deleted one has no history left either — its history read fails
        // with the same 404, which means missing, not an unhandled rejection.
        void loadHistory(id).then(
          ({ items }) => {
            if (!alive) return;
            if (items.length > 0) {
              setReaped(true);
              void load();
            } else {
              setMissing(true);
            }
          },
          () => {
            if (alive) setMissing(true);
          },
        );
        return;
      }
      if (data) setInfo(data);
      void load();
      s = new ConversationSocket(id, {
        event: (ev) => {
          // Connected, the session is loaded: its details now carry its plan mode.
          if (ev.type === 'connected') void refreshInfo();
          if (ev.type === 'connected' || ev.type === 'human_input_answered' || ev.type === 'cancel') return;
          setChat((c) => apply(c, ev));
          // The turn is over: the transcript now has it, with its number. The
          // first turn also names the conversation, so its details are read
          // again for the title.
          if (ev.type === 'done') {
            void load();
            void refreshInfo();
          }
        },
        state: setSock,
        reopened: () => void load(),
      });
      socket.current = s;
    });
    return () => {
      alive = false;
      s?.close();
      socket.current = null;
    };
  }, [id, load]);

  // The scroller is the message list on a desktop (the page scrolls on a
  // phone, where the list has no overflow of its own).
  const scrollToBottom = () => {
    const ol = listRef.current;
    if (ol && ol.scrollHeight > ol.clientHeight + 1) ol.scrollTop = ol.scrollHeight;
    else bottom.current?.scrollIntoView({ block: 'end' });
  };
  const atBottom = () => {
    const ol = listRef.current;
    if (ol && ol.scrollHeight > ol.clientHeight + 1) return ol.scrollTop + ol.clientHeight >= ol.scrollHeight - 120;
    const b = bottom.current?.getBoundingClientRect();
    return !b || b.bottom <= window.innerHeight + 120;
  };

  // Follow the conversation as it grows, unless the operator scrolled up.
  useLayoutEffect(() => {
    if (stick.current) scrollToBottom();
  }, [chat.items]);
  useEffect(() => {
    const onScroll = () => {
      stick.current = atBottom();
      setStuck(stick.current);
    };
    window.addEventListener('scroll', onScroll, true);
    return () => window.removeEventListener('scroll', onScroll, true);
  }, []);

  // One page of older history, prepended above the loaded transcript.
  const loadEarlier = async () => {
    const offset = Math.max(0, historyTotal - loadedCount - HISTORY_PAGE);
    const page = await get(
      api.GET('/conversations/{id}/history', { params: { path: { id }, query: { limit: HISTORY_PAGE, offset } } }),
      'earlier messages',
    );
    const items = page.data ?? [];
    setEarlier((e) => [...items, ...e]);
    setLoadedCount((n) => n + items.length);
  };
  const toBottom = () => {
    stick.current = true;
    setStuck(true);
    scrollToBottom();
  };

  const send = (text: string, think: boolean): boolean => {
    if (!socket.current?.send({ type: 'user_turn', text, force_think: think || undefined })) return false;
    stick.current = true;
    setChat((c) => sent(c, text));
    return true;
  };
  const answer = (q: Extract<Item, { kind: 'question' }>, a: string) => {
    if (socket.current?.send({ type: 'human_input_answer', request_id: q.id, answer: a })) setChat((c) => answered(c, q.id, a));
  };
  const cancel = () => socket.current?.send({ type: 'cancel' });

  // The reply whose inspect button is under the pointer or focused, by its
  // place in the timeline; that reply is shaded, its buttons in the corner.
  const [inspected, setInspected] = useState<number | null>(null);
  // The turns whose record is open under their reply, by turn number.
  const [opened, setOpened] = useState<ReadonlySet<number>>(new Set());
  const toggleTurn = (turn: number) =>
    setOpened((o) => {
      const next = new Set(o);
      if (!next.delete(turn)) next.add(turn);
      return next;
    });
  const endSession = async () => {
    const ok = await ask({
      title: 'End this session?',
      message: 'Its worker stops and its checkpoint is deleted; the transcript stays.',
      confirm: 'End session',
    });
    if (!ok) return;
    const { error } = await api.POST('/conversations/{id}/stop', { params: { path: { id } } });
    if (error) alert(errorMessage(error));
    else void load();
  };
  const remove = async () => {
    const ok = await ask({
      title: 'Delete this conversation?',
      message: 'Everything recorded for it goes too. This cannot be undone.',
      confirm: 'Delete',
      danger: true,
    });
    if (!ok) return;
    const { error } = await api.DELETE('/conversations/{id}', { params: { path: { id } } });
    if (error) alert(errorMessage(error));
    else route('/conversations');
  };

  if (missing) {
    return (
      <div class="card">
        <p>This conversation does not exist.</p>
        <a href="/conversations">All agents</a>
      </div>
    );
  }

  const title = info?.name || shortId(id);
  // A conversation's tab carries its name, not just the section's.
  useEffect(() => {
    document.title = `${title} · Nine`;
  }, [title]);
  return (
    <div class={styles.chat}>
      <div class={styles.headWrap}>
      <header class={styles.head}>
        <div class={styles.headTitle}>
        <div class={styles.title}>
          {ro ? (
            <h2>{title}</h2>
          ) : (
            <Title
              id={id}
              title={title}
              onRenamed={(name) => {
                setInfo((i) => ({ ...(i ?? {}), name }));
                onRenamed?.();
              }}
            />
          )}
          <span class={styles.sockState} data-state={reaped ? 'done' : sock} role="status">
            {[info?.role, reaped ? 'finished' : sock === 'open' ? '' : sock === 'connecting' ? 'connecting…' : 'reconnecting…'].filter(Boolean).join(' · ')}
          </span>
        </div>
        </div>
        <div class={styles.headControls}>
        <div class={styles.actions}>
          {!ro && (
            <>
              <button
                type="button"
                class={`${detail.action} ${detail.iconAction} ${styles.hact}`}
                disabled={attaching}
                data-label="Attach"
                aria-label="Attach a file"
                title={attaching ? 'Uploading…' : 'Attach a file: it is uploaded to the workspace and named in your message'}
                onClick={() => fileInput.current?.click()}
              >
                <Icon name="filePlus" size={14} />
              </button>
              <input
                ref={fileInput}
                type="file"
                multiple
                aria-label="Attach files"
                style={{ display: 'none' }}
                onChange={(e) => {
                  void attach(e.currentTarget.files);
                  e.currentTarget.value = '';
                }}
              />
              <button
                type="button"
                class={`${detail.action} ${detail.iconAction} ${styles.hact}`}
                aria-pressed={think}
                data-label="Think"
                aria-label="Think"
                title={think ? 'Think: on for the next message' : 'Think: reason before answering the next message'}
                onClick={() => setThink(!think)}
              >
                <Icon name="brain" size={14} />
              </button>
              {info?.plan_mode && (
                <PlanButton id={id} mode={info.plan_mode} onChange={(plan_mode) => setInfo((i) => ({ ...(i ?? {}), plan_mode }))} onError={setFormError} bare />
              )}
              <a
                class={`${detail.action} ${detail.iconAction} ${styles.hact}`}
                href={`/conversations/reflect-${encodeURIComponent(id)}`}
                data-label="Reflect"
                aria-label="Self-reflection sub-process"
                title="Open this agent's self-reflection sub-process (reflect-<id>) in the agent view"
              >
                <Icon name="journal" size={14} />
              </a>
            </>
          )}
          <button
            type="button"
            class={`${detail.action} ${detail.iconAction} ${styles.hact}`}
            aria-expanded={panel}
            data-label="Context"
            aria-label="Context"
            title={panel ? 'Hide the context' : 'Context: what the next model call would be shown'}
            onClick={() => setPanel(!panel)}
          >
            <Icon name="context" size={14} />
          </button>
          {!ro && (
            <>
              <button type="button" class={`${detail.action} ${detail.iconAction} ${styles.hact}`} data-label="End" aria-label="End session" title="End session" onClick={endSession}>
                <Icon name="power" size={14} />
              </button>
              <button
                type="button"
                class={`${detail.action} ${detail.iconAction} ${styles.hact} ${detail.danger}`}
                data-label="Delete"
                aria-label="Delete"
                title="Delete this conversation"
                onClick={remove}
              >
                <Icon name="trash" size={14} />
              </button>
            </>
          )}
        </div>
        {hasBoard && onToggleBoard && (
          <button
            type="button"
            class={`${detail.action} ${detail.iconAction} ${styles.hact} ${styles.boardBtn}`}
            aria-expanded={boardOpen}
            data-label="Board"
            aria-label="Board"
            title={boardOpen ? 'Hide the board' : 'Show the board'}
            onClick={onToggleBoard}
          >
            <Icon name="board" size={14} />
          </button>
        )}
        {!ro && chat.busy && (
          <button
            type="button"
            class={`${detail.action} ${detail.iconAction} ${styles.hact} ${detail.danger} ${styles.stopBtn}`}
            data-label="Stop"
            aria-label="Stop the conversation"
            title="Stop the conversation"
            onClick={cancel}
          >
            <Icon name="stop" size={14} />
          </button>
        )}
        {/* A phone has no room for the icon row, so the same actions live in a
            menu; on a desktop the menu is display:none and only the row shows. */}
        <details class={styles.moreMenu} ref={menuRef}>
          <summary role="button" aria-label="More actions" title="More actions">
            <Icon name="menu" size={18} />
          </summary>
          <div class={styles.moreList}>
            {!ro && (
              <>
                <button
                  type="button"
                  aria-label="Attach a file"
                  onClick={() => {
                    fileInput.current?.click();
                    closeMenu();
                  }}
                >
                  <Icon name="filePlus" size={14} /> Attach
                </button>
                <button
                  type="button"
                  aria-pressed={think}
                  aria-label="Think"
                  onClick={() => {
                    setThink(!think);
                    closeMenu();
                  }}
                >
                  <Icon name="brain" size={14} /> Think
                </button>
                {info?.plan_mode && (
                  <PlanButton id={id} mode={info.plan_mode} onChange={(plan_mode) => setInfo((i) => ({ ...(i ?? {}), plan_mode }))} onError={setFormError} />
                )}
                <a
                  href={`/system/reflections?agent=${encodeURIComponent(id)}`}
                  onClick={closeMenu}
                >
                  <Icon name="journal" size={14} /> Reflections
                </a>
                {chat.busy && (
                  <button
                    type="button"
                    class={detail.danger}
                    aria-label="Stop the conversation"
                    onClick={() => {
                      cancel();
                      closeMenu();
                    }}
                  >
                    <Icon name="stop" size={14} /> Stop
                  </button>
                )}
              </>
            )}
            <button
              type="button"
              aria-expanded={panel}
              aria-label="Context"
              onClick={() => {
                setPanel(!panel);
                closeMenu();
              }}
            >
              <Icon name="context" size={14} /> Context
            </button>
            {!ro && (
              <>
                <button
                  type="button"
                  aria-label="End session"
                  onClick={() => {
                    endSession();
                    closeMenu();
                  }}
                >
                  <Icon name="power" size={14} /> End session
                </button>
                <button
                  type="button"
                  class={detail.danger}
                  aria-label="Delete"
                  onClick={() => {
                    remove();
                    closeMenu();
                  }}
                >
                  <Icon name="trash" size={14} /> Delete
                </button>
              </>
            )}
          </div>
        </details>
        </div>
      </header>

      {panel && <ContextPanel id={id} model={llm.model} provider={llm.provider} context={chat.context ?? contextNow} />}
      {hasBoard && boardOpen && (
        <section class={`card ${styles.context}`} aria-label="Board">
          <BoardPanel conversation={id} />
        </section>
      )}
      </div>
      {loadError && <ErrorBox message={loadError} onRetry={() => void loadRef.current()} />}

      <ol class={styles.timeline} aria-label="Messages" ref={listRef}>
        {historyTotal > loadedCount && (
          <li class={styles.earlier}>
            <button type="button" onClick={loadEarlier}>
              Load earlier messages
            </button>
          </li>
        )}
        {fromHistory(earlier).map((item, i) => (
          <li key={`e${i}`} class={styles[item.kind]}>
            <ItemView item={item} id={id} onAnswer={answer} onInspect={() => {}} opened={opened} onToggleTurn={toggleTurn} />
          </li>
        ))}
        {chat.items.length === 0 && earlier.length === 0 && !loadError && <li class="muted">No messages yet. Say something.</li>}
        {chat.items.map((item, i) => (
          <li key={i} class={styles[item.kind]} data-inspected={i === inspected || undefined}>
            <ItemView
              item={item}
              id={id}
              onAnswer={answer}
              onInspect={(on) => setInspected(on ? i : null)}
              opened={opened}
              onToggleTurn={toggleTurn}
            />
          </li>
        ))}
        {chat.busy && !chat.items.some((i) => i.kind === 'reply' && i.streaming) && (
          <li class={styles.working} aria-live="polite">
            <span class={styles.thinkDots} aria-hidden="true"><i /><i /><i /></span>
            {chat.stage ? `${chat.stage}…` : 'Working…'}
          </li>
        )}
      </ol>
      {!stuck && (
        <button
          type="button"
          class={styles.toBottom}
          aria-label="Scroll to the latest message"
          title="Scroll to the latest message"
          onClick={toBottom}
        >
          <Icon name="next" size={18} />
        </button>
      )}
      <div ref={bottom} />

      {!ro && (
        <footer class={styles.footer}>
          <Composer
            id={id}
            busy={chat.busy}
            onSend={send}
            think={think}
            attachments={attachments}
            error={formError}
            setError={setFormError}
            areaRef={area}
            onRemoveAttachment={(p) => setAttachments((a) => a.filter((x) => x !== p))}
            onCleared={() => {
              setAttachments([]);
              setThink(false);
            }}
            onDropFiles={(files) => void attach(files)}
          />
        </footer>
      )}
    </div>
  );
}

/**
 * The conversation's name, which a click turns into a field: Enter or leaving
 * the field saves it, Escape keeps the old one.
 */
function Title({ id, title, onRenamed }: { id: string; title: string; onRenamed: (name: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) field.current?.select();
  }, [editing]);

  const save = async () => {
    const name = draft.trim();
    if (saving) return;
    if (!name || name === title) {
      setEditing(false);
      setError(null);
      return;
    }
    setSaving(true);
    const { data, error: e } = await api.PATCH('/conversations/{id}', { params: { path: { id } }, body: { name } });
    setSaving(false);
    if (!data) {
      setError(errorMessage(e, 'Could not rename the conversation.'));
      field.current?.focus();
      return;
    }
    setError(null);
    setEditing(false);
    onRenamed(data.name);
  };

  if (!editing) {
    return (
      <h2>
        <button
          type="button"
          class={styles.rename}
          title="Rename"
          aria-label={`${title}, rename`}
          onClick={() => {
            setDraft(title);
            setEditing(true);
          }}
        >
          {title}
        </button>
      </h2>
    );
  }
  return (
    <div class={styles.renaming}>
      <input
        ref={field}
        class={styles.nameField}
        aria-label="Conversation name"
        maxLength={80}
        value={draft}
        disabled={saving}
        onInput={(e) => setDraft((e.target as HTMLInputElement).value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void save();
          } else if (e.key === 'Escape') {
            setEditing(false);
            setError(null);
          }
        }}
        onBlur={() => void save()}
      />
      {error && (
        <span class="error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

/**
 * Copies a message's text, as Markdown, to the clipboard. It answers the way
 * the UI's other buttons do, by its shade: dark for a moment when the copy
 * went through, red when the browser refused it.
 */
function CopyMd({ text, what }: { text: string; what: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    // About as long as a click: a flash, not a state.
    const t = setTimeout(() => setState('idle'), 150);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <button
      type="button"
      class={styles.copy}
      data-state={state === 'idle' ? undefined : state}
      title={`Copy ${what} as Markdown`}
      aria-label={`Copy ${what} as Markdown`}
      onClick={() => void copyText(text).then((ok) => setState(ok ? 'copied' : 'failed'))}
    >
      MD
    </button>
  );
}

/**
 * The operator's message: the accent bubble. Clicking it opens a small
 * details box holding the copy-as-Markdown button, like Nine's replies.
 */
function UserItem({ item }: { item: Extract<Item, { kind: 'user' }> }) {
  const [open, setOpen] = useState(false);
  const onBubbleClick = (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest('a,button,input,textarea,summary,select')) return;
    setOpen((o) => !o);
  };
  const onBubbleKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setOpen((o) => !o);
    }
  };
  return (
    <div class={styles.userRow} data-open={open || undefined}>
      <div class={styles.userMain}>
        <div class={styles.replyMeta}>
          <strong>You</strong>
          {item.ts && (
            <time class={styles.ts} dateTime={item.ts} title={new Date(item.ts).toLocaleString()}>
              {ago(item.ts)}
            </time>
          )}
        </div>
        <div
          class={styles.bubble}
          data-pending={item.pending || undefined}
          role="button"
          tabIndex={0}
          aria-expanded={open}
          aria-label={open ? 'Hide the message details' : 'Show the message details'}
          title="Click to open the message details"
          onClick={onBubbleClick}
          onKeyDown={onBubbleKey}
        >
          {item.text}
        </div>
        {open && (
          <div class={styles.turnBox}>
            <div class={styles.turnTools}>
              <CopyMd text={item.text} what="your message" />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ItemView({
  item,
  id,
  onAnswer,
  onInspect,
  opened,
  onToggleTurn,
}: {
  item: Item;
  id: string;
  onAnswer: (q: Extract<Item, { kind: 'question' }>, a: string) => void;
  onInspect: (on: boolean) => void;
  opened: ReadonlySet<number>;
  onToggleTurn: (turn: number) => void;
}) {
  switch (item.kind) {
    case 'user':
      return <UserItem item={item} />;
    case 'reply': {
      const hasTurn = item.turn !== undefined;
      const open = hasTurn && opened.has(item.turn!);
      // A click on the message opens its details; clicks on links and buttons
      // inside the bubble keep their own behavior.
      const onBubbleClick = (e: MouseEvent) => {
        if (!hasTurn || item.streaming) return;
        if ((e.target as HTMLElement).closest('a,button,input,textarea,summary,select')) return;
        onToggleTurn(item.turn!);
      };
      const onBubbleKey = (e: KeyboardEvent) => {
        if (!hasTurn || item.streaming) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onToggleTurn(item.turn!);
        }
      };
      return (
        <div
          class={styles.reply}
          data-open={open || undefined}
          onMouseEnter={() => onInspect(true)}
          onMouseLeave={() => onInspect(false)}
        >
          <span class={styles.avatar} aria-hidden="true">
            9
          </span>
          <div class={styles.replyBody}>
            <div class={styles.replyMeta}>
              <strong>Nine</strong>
              {item.ts && (
                <time class={styles.ts} dateTime={item.ts} title={new Date(item.ts).toLocaleString()}>
                  {ago(item.ts)}
                </time>
              )}
            </div>
            <div
              class={styles.replyBubble}
              role={hasTurn && !item.streaming ? 'button' : undefined}
              tabIndex={hasTurn && !item.streaming ? 0 : undefined}
              aria-expanded={hasTurn ? open : undefined}
              aria-label={hasTurn ? (open ? 'Hide the turn details' : 'Show the turn details') : undefined}
              title={hasTurn ? 'Click to open the turn details' : undefined}
              onClick={onBubbleClick}
              onKeyDown={onBubbleKey}
            >
              <Markdown text={item.text} class={styles.md} />
              {item.streaming && <span class={styles.caret} aria-hidden="true" />}
            </div>
            {open && (
              <div class={styles.turnBox}>
                <div class={styles.turnTools}>
                  <CopyMd text={item.text} what="the reply" />
                </div>
                <TurnDetail id={id} n={item.turn!} />
              </div>
            )}
          </div>
        </div>
      );
    }
    case 'tool':
      return (
        <details class={styles.toolBox}>
          <summary>
            <span class={styles.toolDot} data-done={item.done ? 'true' : undefined} aria-hidden="true" />
            <span class={styles.toolName}>{item.name}</span>
            <span class="muted">
              {item.done ? 'done' : 'running…'}
              {item.ts && (
                <>
                  {' '}
                  · <time dateTime={item.ts}>{ago(item.ts)}</time>
                </>
              )}
            </span>
          </summary>
          {item.input !== undefined && item.input !== null && <Json value={item.input} class={styles.pre} />}
          {item.output !== undefined && <Json value={item.output} class={styles.pre} />}
        </details>
      );
    case 'workflow':
      // A workflow the agent runs, as a tool-call box: the plan and each step's status.
      return (
        <details class={styles.toolBox} open={item.status !== 'done' && item.status !== 'failed' && item.status !== 'cancelled'}>
          <summary>
            <span class={styles.toolName}>workflow · {item.name}</span>
            <span class="muted">{item.status}</span>
          </summary>
          {item.steps.length > 0 && (
            <ol class={styles.wfSteps}>
              {item.steps.map((s) => (
                <li key={s.id}>
                  <span class={styles.wfStatus} data-status={s.status}>{s.status}</span>
                  <span>{s.label}</span>
                </li>
              ))}
            </ol>
          )}
        </details>
      );
    case 'agent':
      return (
        <div class={styles.agentLine}>
          <strong>Sub-agent {item.role ? item.role : shortId(item.id)}</strong>
          <span class={styles.agentTask}>{item.task ?? ''}</span>
          <span class="muted">{item.status ?? 'running…'}</span>
        </div>
      );
    case 'question':
      return <Question q={item} onAnswer={onAnswer} />;
    case 'thinking':
      // Open while the model reasons; folded once its call moves on.
      return (
        <details class={styles.thinkingBox} open={!item.done}>
          <summary>
            <span class={styles.thinkLabel}>Reasoning</span>
            {!item.done && <span class={styles.thinkDots} aria-hidden="true"><i /><i /><i /></span>}
            {item.step > 0 && <span class="muted"> · call {item.step}</span>}
          </summary>
          <p class={styles.thinkingText}>{item.text}</p>
        </details>
      );
    case 'notice':
      return <div class={styles.noticeBox}>{item.text}</div>;
    case 'error':
      if (item.cancelled) return <p class="muted">{item.text}</p>;
      return (
        <div class={styles.failed} role="alert">
          <strong>The turn failed</strong>
          <p>{item.text}</p>
        </div>
      );
  }
}

function Question({
  q,
  onAnswer,
}: {
  q: Extract<Item, { kind: 'question' }>;
  onAnswer: (q: Extract<Item, { kind: 'question' }>, a: string) => void;
}) {
  const [text, setText] = useState('');
  return (
    <div class={`card ${styles.question}`} role="group" aria-label="Question from the session">
      {q.origin && <p class="muted">From {q.origin}</p>}
      <p class={styles.qText}>{q.question}</p>
      {q.answered !== undefined ? (
        <p class="muted">Answered: {q.answered}</p>
      ) : (
        <>
          {q.options.length > 0 && (
            <div class={styles.options}>
              {q.options.map((o) => (
                <button key={o} type="button" class="button" onClick={() => onAnswer(q, o)}>
                  {o}
                </button>
              ))}
            </div>
          )}
          <form
            class={styles.qForm}
            onSubmit={(e) => {
              e.preventDefault();
              if (text.trim()) onAnswer(q, text.trim());
            }}
          >
            <input
              class="input"
              aria-label="Your answer"
              placeholder={q.options.length ? 'Or answer in your own words' : 'Your answer'}
              value={text}
              onInput={(e) => setText((e.target as HTMLInputElement).value)}
            />
            <button type="submit" class="button" disabled={!text.trim()}>
              Answer
            </button>
          </form>
        </>
      )}
    </div>
  );
}

/** The tallest the message box grows before it scrolls, in px. */
const MAX_INPUT = 200;

function Composer({
  busy,
  onSend,
  think,
  attachments,
  error,
  setError,
  areaRef,
  onRemoveAttachment,
  onCleared,
  onDropFiles,
}: {
  id: string;
  busy: boolean;
  onSend: (text: string, think: boolean) => boolean;
  think: boolean;
  attachments: string[];
  error: string | null;
  setError: (e: string | null) => void;
  areaRef: { current: HTMLTextAreaElement | null };
  onRemoveAttachment: (p: string) => void;
  onCleared: () => void;
  onDropFiles: (files: FileList | null) => void;
}) {
  const [text, setText] = useState('');
  // Dropping files anywhere on the composer attaches them, like the Data page.
  const [dragging, setDragging] = useState(false);
  const area = areaRef;
  // The custom caret: a hidden mirror of the textarea's text up to the
  // selection, whose marker's position the caret copies.
  const mirror = useRef<HTMLDivElement>(null);
  const marker = useRef<HTMLSpanElement>(null);
  const caretEl = useRef<HTMLDivElement>(null);

  const updateCaret = useCallback(() => {
    const el = area.current, m = mirror.current, mk = marker.current, c = caretEl.current;
    if (!el || !m || !mk || !c) return;
    m.textContent = el.value.slice(0, el.selectionStart ?? el.value.length);
    mk.textContent = '​';
    m.appendChild(mk);
    // The mirror overlays the textarea's content box exactly — the row's
    // padding and the textarea's flex offset included — so the caret lands on
    // the text, not offset from it.
    m.style.left = `${el.offsetLeft + el.clientLeft}px`;
    m.style.top = `${el.offsetTop + el.clientTop}px`;
    m.style.width = `${el.clientWidth}px`;
    m.style.height = `${el.clientHeight}px`;
    c.style.transform = `translate(${el.offsetLeft + mk.offsetLeft - el.scrollLeft}px, ${el.offsetTop + mk.offsetTop - el.scrollTop}px)`;
    c.style.height = `${mk.offsetHeight || 22}px`;
  }, []);

  useLayoutEffect(() => {
    updateCaret();
  }, [text, updateCaret]);
  useEffect(() => {
    window.addEventListener('resize', updateCaret);
    return () => window.removeEventListener('resize', updateCaret);
  }, [updateCaret]);

  const grow = () => fit(area.current, MAX_INPUT);
  const submit = () => {
    // The message is the text plus one line per attached file.
    const t = [text.trim(), ...attachments.map((p) => `Attached file: ${p}`)].filter(Boolean).join('\n\n');
    if (!t) return;
    if (!onSend(t, think)) {
      setError('Not connected yet; try again in a moment.');
      return;
    }
    setError(null);
    setText('');
    onCleared();
    requestAnimationFrame(grow);
  };

  return (
    <form
      class={`${styles.composer} ${dragging ? styles.dragging : ''}`}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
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
        // Dropped files attach through the same upload path as the header's
        // Attach button.
        void onDropFiles(e.dataTransfer?.files ?? null);
      }}
    >
      {error && <p class="error">{error}</p>}
      {attachments.length > 0 && (
        <ul class={styles.attachChips} aria-label="Attached files">
          {attachments.map((p) => (
            <li key={p} class={styles.attachChip}>
              <Icon name="file" size={14} />
              <span class={styles.attachName}>{p}</span>
              <button
                type="button"
                class={styles.attachRemove}
                aria-label={`Remove ${p}`}
                title="Remove this attachment"
                onClick={() => onRemoveAttachment(p)}
              >
                <Icon name="close" size={12} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div class={styles.msgRow}>
        <textarea
          ref={area}
          class={styles.input}
          rows={1}
          aria-label="Message"
          placeholder={busy ? 'A message now waits for the turn to finish' : 'Message — Enter sends'}
          title="Enter sends, Shift+Enter for a new line"
          value={text}
          onInput={(e) => {
            setText((e.target as HTMLTextAreaElement).value);
            grow();
            updateCaret();
          }}
          onKeyUp={updateCaret}
          onClick={updateCaret}
          onSelect={updateCaret}
          onFocus={updateCaret}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div ref={mirror} class={`${styles.input} ${styles.mirror}`} aria-hidden="true">
          <span ref={marker} />
        </div>
        <div ref={caretEl} class={styles.caret} aria-hidden="true" />
        <button
          type="submit"
          class={`button ${styles.sendBtn}`}
          disabled={busy || (!text.trim() && attachments.length === 0)}
          aria-label="Send the message"
          title="Send (Enter)"
        >
          <Icon name="send" size={16} />
        </button>
      </div>
    </form>
  );
}

/** The plan modes a session can run in, in the order a click steps through
 * them (docs/thinking-and-planning.md). */
const PLAN_MODES = ['off', 'plan-only', 'always'] as const;

const PLAN_HELP: Record<string, string> = {
  off: 'Plan: off. The session acts without a plan first',
  'plan-only': 'Plan: plan-only. The session plans when the task calls for it',
  always: 'Plan: always. The session plans before every turn',
};

/**
 * The session's plan mode, beside Think and shaped like it: a click moves to
 * the next mode, for this session only. Light when off, edged when plan-only,
 * dark when always.
 */
function PlanButton(props: { id: string; mode: string; onChange: (mode: string) => void; onError: (e: string | null) => void; bare?: boolean }) {
  const [busy, setBusy] = useState(false);
  const at = PLAN_MODES.indexOf(props.mode as (typeof PLAN_MODES)[number]);
  const next = PLAN_MODES[(at + 1) % PLAN_MODES.length];
  const change = async () => {
    setBusy(true);
    props.onError(null);
    const { data, error: e } = await api.POST('/conversations/{id}/plan-mode', {
      params: { path: { id: props.id } },
      body: { mode: next },
    });
    setBusy(false);
    if (data) props.onChange(data.plan_mode);
    else props.onError(errorMessage(e, 'Could not change the plan mode.'));
  };
  // bare: icon-only, for the chat header's action row.
  if (props.bare) {
    return (
      <button
        type="button"
        class={`${detail.action} ${detail.iconAction} ${styles.hact}`}
        data-mode={props.mode}
        data-label="Plan"
        disabled={busy}
        aria-label={`Plan: ${props.mode}`}
        title={`${PLAN_HELP[props.mode] ?? `Plan: ${props.mode}`}. Click for ${next}.`}
        onClick={() => void change()}
      >
        <Icon name="plan" size={14} />
      </button>
    );
  }
  return (
    <button
      type="button"
      class={`${styles.think} ${styles.planMode}`}
      data-mode={props.mode}
      disabled={busy}
      aria-label={`Plan: ${props.mode}`}
      title={`${PLAN_HELP[props.mode] ?? `Plan: ${props.mode}`}. Click for ${next}.`}
      onClick={() => void change()}
    >
      <Icon name="plan" size={14} /> Plan
    </button>
  );
}

/**
 * Under the message box, always in view: the model that answers and how much
 * of its context the latest call used (marked from 90%, where the daemon
 * starts trimming).
 */
function SessionBar(props: { model: string; provider: string; context?: { used: number; budget: number } }) {
  const { model, provider, context } = props;
  const known = !!context && context.budget > 0;
  const share = known ? context.used / context.budget : 0;
  return (
    <div class={styles.controls}>
      <span class={styles.model} title={model ? `The model that answers: ${model}, on ${provider}` : undefined}>
        {provider && <span class={styles.provider}>{provider}</span>}
        {provider && model && <span aria-hidden="true"> | </span>}
        {model}
      </span>
      {known ? (
        <span
          class={share >= 0.9 ? styles.ctxWarn : styles.ctx}
          title={`The latest model call used ${context.used} of ${context.budget} context tokens${share >= 0.9 ? '; past 90% the daemon trims older context' : ''}`}
        >
          ctx {tokens(context.used)} / {tokens(context.budget)}
          <span class={styles.ctxBar} aria-hidden="true">
            <span class={styles.ctxFill} style={{ width: `${Math.min(100, share * 100)}%` }} data-warn={share >= 0.9 || undefined} />
          </span>
        </span>
      ) : (
        <span class={styles.ctx} title="Context use shows once the session is loaded">
          ctx –
        </span>
      )}
    </div>
  );
}

/** A token count as a short figure: 950, 9.7k, 32.8k. */
function tokens(n: number): string {
  return n < 1000 ? String(n) : `${(n / 1000).toFixed(1)}k`;
}

/** What the session's next model call would be shown, by section. */
function ContextPanel({
  id,
  model,
  provider,
  context,
}: {
  id: string;
  model: string;
  provider: string;
  context?: { used: number; budget: number };
}) {
  const [report, setReport] = useState<ContextReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.GET('/conversations/{id}/context', { params: { path: { id } } }).then(({ data, error: e }) => {
      if (data?.context) setReport(data.context as unknown as ContextReport);
      else setError(errorMessage(e, 'Could not load the context.'));
    });
  }, [id]);
  return (
    <section class={`card ${styles.context}`} aria-label="Context">
      <SessionBar model={model} provider={provider} context={context} />
      {error && <p class="error">{error}</p>}
      {!report && !error && <Loading />}
      {report && (
        <>
          <p>
            {report.used ?? 0} of {report.budget ?? 0} tokens
          </p>
          <table class={styles.sections}>
            <tbody>
              {(report.sections ?? []).map((s) => (
                <tr key={s.name} class={s.included ? '' : 'muted'}>
                  <th scope="row">{s.name}</th>
                  <td>{s.included ? s.tokens : 'dropped'}</td>
                  <td class="muted">{s.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {report.system && (
            <details>
              <summary>System prompt</summary>
              <pre class={styles.pre}>{report.system}</pre>
            </details>
          )}
        </>
      )}
    </section>
  );
}

/** The daemon's context report (internal/context Report). */
interface ContextReport {
  budget?: number;
  used?: number;
  system?: string;
  sections?: { name: string; priority?: string; tokens: number; included: boolean; detail?: string }[];
}
