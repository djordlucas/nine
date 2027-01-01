import type { ComponentChildren } from 'preact';
import styles from './kit.module.css';

/**
 * The kit's card (adr/web-ui-redesign.md phase 1): a surface panel on a border.
 * Shadows belong to floating things only (menus, dialogs), so the card itself
 * carries none — hierarchy comes from the border.
 */
export function Card({ children, class: extra, href, ...rest }: { children: ComponentChildren; class?: string; href?: string } & Record<string, unknown>) {
  const cls = `${styles.card} ${extra ?? ''}`.trim();
  if (href) {
    return (
      <a href={href} class={cls} {...rest}>
        {children}
      </a>
    );
  }
  return (
    <section class={cls} {...rest}>
      {children}
    </section>
  );
}
