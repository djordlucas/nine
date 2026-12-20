import styles from './ErrorBox.module.css';

/**
 * A load or action failure as a card-level message with a way out: the error
 * text, and a Try again button when the view can reload.
 */
export function ErrorBox({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div class={`error ${styles.box}`} role="alert">
      <span class={styles.message}>{message}</span>
      {onRetry && (
        <button type="button" class="buttonSecondary buttonCompact" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}
