import { signal, effect } from '@preact/signals';

/** `system` follows prefers-color-scheme; the others override it. */
export type Theme = 'system' | 'light' | 'dark';

const KEY = 'nine.theme';

function stored(): Theme {
  try {
    const v = localStorage.getItem(KEY);
    if (v === 'light' || v === 'system') return v;
  } catch {
    // Storage can be unavailable (private mode, blocked site data).
  }
  // Dark first: Nine is a console, and the dark theme is the default look.
  return 'dark';
}

export const theme = signal<Theme>(stored());

effect(() => {
  const t = theme.value;
  if (t === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
  try {
    if (t === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, t);
  } catch {
    // A theme that does not persist still applies to this page.
  }
});

export function cycleTheme() {
  theme.value = theme.value === 'dark' ? 'light' : theme.value === 'light' ? 'system' : 'dark';
}
