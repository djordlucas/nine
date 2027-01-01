import type { ComponentChildren } from 'preact';
import styles from './kit.module.css';

/**
 * The kit's labelled control (adr/web-ui-redesign.md phase 1): label above,
 * the control, then a hint or an error. `control` is any input/select/textarea
 * element the caller renders with the kit's control class.
 */
export function Field({
  label,
  htmlFor,
  hint,
  error,
  children,
  class: extra,
}: {
  label: string;
  htmlFor?: string;
  hint?: string;
  error?: string;
  children: ComponentChildren;
  class?: string;
}) {
  return (
    <div class={`${styles.field} ${extra ?? ''}`.trim()}>
      <label class={styles.label} for={htmlFor}>
        {label}
      </label>
      {children}
      {error ? (
        <span class={styles.fieldError} role="alert">
          {error}
        </span>
      ) : hint ? (
        <span class={styles.hint}>{hint}</span>
      ) : null}
    </div>
  );
}

/** The kit's control class, for inputs/selects/textareas rendered by callers. */
export const controlClass = styles.control;
