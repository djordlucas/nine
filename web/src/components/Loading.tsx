import styles from './Loading.module.css';

/**
 * The place of content that has not arrived yet: a few pulsing rows where the
 * list or card will be, instead of a bare "Loading…" line. Honors
 * prefers-reduced-motion through the global rule on [data-pulse].
 */
export function Loading({ rows = 3, label = 'Loading' }: { rows?: number; label?: string }) {
  return (
    <div class={styles.loading} role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} class={styles.row} style={{ width: `${88 - i * 14}%` }} />
      ))}
      <span class={styles.sr}>{label}…</span>
    </div>
  );
}
