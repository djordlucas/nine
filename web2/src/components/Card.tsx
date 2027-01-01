import type { ComponentChildren } from 'preact';
import styles from './kit.module.css';

/**
 * The kit's card (adr/web-ui-redesign.md phase 1): a surface panel on a border.
 * Shadows belong to floating things only (menus, dialogs), so the card itself
 * carries none — hierarchy comes from the border.
 */
export function Card({ children, class: extra, ...rest }: { children: ComponentChildren; class?: string } & Record<string, unknown>) {
  return (
    <section class={`${styles.card} ${extra ?? ''}`.trim()} {...rest}>
      {children}
    </section>
  );
}
