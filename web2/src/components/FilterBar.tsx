import type { ComponentChildren } from 'preact';
import { Icon } from './Icon';
import styles from './FilterBar.module.css';

export type FilterOption<V extends string> = {
  value: V;
  label: string;
  count?: number;
};

/**
 * One filter control for a list: a search field joined to a segmented row of
 * type options with counts. The search and the segment narrow the list
 * together; the segment's single selection is the parent's state.
 */
export function FilterBar<V extends string>({
  search,
  onSearch,
  searchLabel,
  searchPlaceholder,
  options,
  value,
  onChange,
  optionsLabel,
  actions,
  optionsLayout,
}: {
  optionsLayout?: 'segment' | 'dropdown';
  actions?: ComponentChildren;
  search: string;
  onSearch: (v: string) => void;
  searchLabel: string;
  searchPlaceholder?: string;
  options: FilterOption<V>[];
  value: V;
  onChange: (v: V) => void;
  optionsLabel: string;
}) {
  return (
    <div class={styles.bar}>
      <div class={styles.top}>
      <div class={styles.search}>
        <Icon name="search" size={14} />
        <input
          class="input"
          type="search"
          aria-label={searchLabel}
          placeholder={searchPlaceholder ?? searchLabel}
          value={search}
          onInput={(e) => onSearch(e.currentTarget.value)}
        />
        {search && (
          <button type="button" class={styles.clear} aria-label="Clear the filter" onClick={() => onSearch('')}>
            <Icon name="close" size={12} />
          </button>
        )}
      </div>
      {actions && <div class={styles.actions}>{actions}</div>}
      </div>
      {optionsLayout === 'dropdown' ? (
        <div class={styles.selectWrap}>
          <select
            class={styles.select}
            aria-label={optionsLabel}
            value={value}
            onChange={(e) => onChange(e.currentTarget.value as V)}
          >
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
                {o.count !== undefined ? ` · ${o.count}` : ''}
              </option>
            ))}
          </select>
          <Icon name="chevronDown" size={14} />
        </div>
      ) : (
        <div class={styles.segment} role="group" aria-label={optionsLabel}>
          {options.map((o, i) => (
            <button
              key={o.value}
              type="button"
              class={styles.option}
              style={i > 0 ? { marginLeft: '-2px' } : undefined}
              aria-pressed={value === o.value}
              onClick={() => onChange(o.value)}
            >
              {o.label}
              {o.count !== undefined && <span class={styles.count}>{o.count}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
