import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { sections, sectionFor } from '../sections';
import { api, authRequired, get, signOut } from '../api/client';
import { attentionEvents, loadAttention } from '../inbox';
import { useLive } from '../live';
import { Icon } from './Icon';
import styles from './Shell.module.css';

/**
 * The frame around every section: the section header is the app's one bar —
 * brand, section links, and the controls at the right. Under 768px the
 * links collapse into a bottom tab bar.
 */
export function Shell({ children }: { children: ComponentChildren }) {
  const { path } = useLocation();
  const current = sectionFor(path);
  const waiting = useWaiting();
  const instance = useInstanceName();
  const daemonUp = useDaemonUp();

  const content = useRef<HTMLElement>(null);
  // The tab's title names the section, so an open Nine tab is identifiable.
  useEffect(() => {
    document.title = current ? `${current.label} · Nine` : 'Nine';
    // Keyboard focus follows the navigation, so Tab starts in the new page
    // instead of on the link that was just clicked.
    content.current?.focus({ preventScroll: true });
  }, [current]);

  return (
    <div class={styles.shell}>
      <a class={styles.skipLink} href="#content">
        Skip to content
      </a>

      <div class={styles.main}>
        {/* The section header is the app's one bar: brand, the section links
           and the controls at the right — the links are named, so no section
           title beside them. (The old separate top bar is gone; on a phone
           the links collapse into the bottom tab bar.) */}
        <header class={styles.header}>
          <a class={styles.brand} href="/">
            Nine
            {instance && <span class={styles.instance} title="This instance's name">{instance}</span>}
          </a>
          <nav class={styles.headNav} aria-label="Sections">
            {sections.map((s) => (
              <a
                key={s.path}
                href={s.path}
                class={styles.railLink}
                aria-current={s === current ? 'page' : undefined}
                title={s.label}
              >
                <Icon name={s.icon} />
                <span>{s.label}</span>
                {s.path === '/inbox' && <Badge n={waiting} />}
              </a>
            ))}
          </nav>
          <div class={styles.headerFoot}>
            <Controls />
          </div>
        </header>
        {daemonUp === false && (
          <div class={styles.offline} role="status">
            <Icon name="power" size={14} />
            <span>
              The daemon is not connected — this UI is up, but turns and background processes are paused until it returns.
            </span>
          </div>
        )}
        <main class={styles.content} id="content" tabIndex={-1} ref={content}>
          {children}
        </main>
      </div>

      <nav class={styles.tabs} aria-label="Sections">
        {sections.map((s) => (
          <a
            key={s.path}
            href={s.path}
            class={styles.tab}
            aria-current={s === current ? 'page' : undefined}
          >
            <Icon name={s.icon} size={20} />
            <span class={styles.tabLabel}>{s.label}</span>
            {s.path === '/inbox' && <Badge n={waiting} />}
          </a>
        ))}
      </nav>
    </div>
  );
}

/**
 * Whether the daemon answers, polled through /health: null until the first
 * answer (no banner while unknown), false when the daemon is unreachable.
 */
function useDaemonUp(): boolean | null {
  const [up, setUp] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    const check = () =>
      void get(api.GET('/health'), 'the daemon health').then(
        (h) => alive && setUp(h.daemon_connected === true),
        () => alive && setUp(false),
      );
    check();
    const t = setInterval(check, 10000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  return up;
}

/**
 * This instance's display name, from the daemon's status; empty until known,
 * and while it is still the placeholder "nine" the word mark already says.
 */
function useInstanceName(): string {
  const { data } = useLive(async () => (await get(api.GET('/status'), 'the daemon status')).instance_name ?? '', []);
  return data && data.toLowerCase() !== 'nine' ? data : '';
}

/** How many approvals and questions wait for the operator; 0 until known. */
function useWaiting(): number {
  const { data } = useLive(loadAttention, attentionEvents);
  return data ? data.requests.length + data.questions.length : 0;
}

/** The count of what waits in the Inbox, on its link (adr/web-ui.md §5). */
function Badge({ n }: { n: number }) {
  if (n <= 0) return null;
  return (
    <span class={styles.badge} aria-label={`${n} waiting`}>
      {n}
    </span>
  );
}

function Controls() {
  return (
    <>
      {authRequired.value && (
        <button type="button" class={styles.control} onClick={() => void signOut()} aria-label="Sign out" title="Sign out">
          <Icon name="power" size={16} />
          <span class={styles.controlText}>Sign out</span>
        </button>
      )}
    </>
  );
}
