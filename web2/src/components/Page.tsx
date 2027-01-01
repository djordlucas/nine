import type { ComponentChildren } from 'preact';
import layout from './layout.module.css';
import tabs from './Tabs.module.css';

/**
 * The page primitive (adr/web-ui-redesign.md phase 2): a section wrapper with
 * a title row — title left, actions right — and a body. Every section renders
 * through this so headers align across the app.
 */
export function Page({
  title,
  subtitle,
  actions,
  children,
  class: extra,
}: {
  title: string;
  subtitle?: string;
  actions?: ComponentChildren;
  children: ComponentChildren;
  class?: string;
}) {
  return (
    <div class={`${layout.section} ${extra ?? ''}`.trim()}>
      <header class={layout.pageHead}>
        <div>
          <h1 class={layout.title}>{title}</h1>
          {subtitle && <p class={layout.subtitle}>{subtitle}</p>}
        </div>
        {actions && <div class={layout.actions}>{actions}</div>}
      </header>
      <div class={layout.body}>{children}</div>
    </div>
  );
}

export interface NavView {
  path: string;
  label: string;
}

/**
 * The sub-section tab strip (Agents | Goals, Builder's views, System's,
 * Data's): one component, one style. `current` is the active view's path.
 */
export function SectionNav({ views, current, label }: { views: NavView[]; current: string; label: string }) {
  return (
    <nav class={tabs.views} aria-label={label}>
      {views.map((v) => (
        <a key={v.path} href={v.path} class={tabs.view} aria-current={v.path === current ? 'page' : undefined}>
          {v.label}
        </a>
      ))}
    </nav>
  );
}
