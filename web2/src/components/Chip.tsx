import type { ComponentChildren } from 'preact';
import styles from './kit.module.css';

export type ChipTone = 'ok' | 'warn' | 'danger' | 'accent' | 'muted';

const toneClass: Record<ChipTone, string> = {
  ok: styles.chipOk,
  warn: styles.chipWarn,
  danger: styles.chipDanger,
  accent: styles.chipAccent,
  muted: styles.chipMuted,
};

/**
 * The kit's status chip (adr/web-ui-redesign.md phase 1): a tone + text, for
 * states (active, paused, running, …). Tone maps to the semantic state tokens
 * so state colours stay in one place.
 */
export function Chip({ tone = 'muted', children, title }: { tone?: ChipTone; children: ComponentChildren; title?: string }) {
  return (
    <span class={`${styles.chip} ${toneClass[tone]}`} title={title}>
      {children}
    </span>
  );
}

/** A count pinned on a nav item (the Inbox's waiting count). */
export function Badge({ n, label }: { n: number; label: string }) {
  if (n <= 0) return null;
  return (
    <span class={styles.badge} aria-label={label}>
      {n}
    </span>
  );
}
