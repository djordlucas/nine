# Component kit

The kit every section is rebuilt on (adr/web-ui-redesign.md phase 1). Import from
`./components` (the barrel `index.ts`). Until a page is migrated, the global classes in
`tokens.css` (`.button`, `.card`, `.input`, `.empty`, …) remain as aliases with the same
look, so nothing breaks mid-refactor.

Rules (from the ui-skills craft-system input, recorded in the ADR):

- Every colour is a token; no loose hex in components. One icon set (`Icon.tsx`).
- Every interactive component has the full states matrix below.
- Hover is subtler than selected; selecting never changes font weight; the focus ring is
  keyboard-only (`:focus-visible`); loading keeps the element's exact size; shadows only
  on floating things (dialogs, popovers) at two strengths.
- One primary action per screen.
- A change to a shared piece lists every screen it touches before it propagates.

## Components and states matrix

| Component | Variants / sizes | States |
|---|---|---|
| `Button` | primary, secondary, ghost, danger × md, sm, icon; `href` renders an anchor | normal, hover, active, focus-visible, disabled, loading (`data-loading`, keeps size) |
| `Field` | wraps input/select/textarea via `controlClass`; optional hint/error | normal, focus (accent ring), invalid (`aria-invalid` + error text) |
| `Chip` | tones ok, warn, danger, accent, muted | static (state colour only) |
| `Badge` | count on a nav item | hidden at 0 |
| `Card` | surface panel, border only (no shadow — not floating) | static |
| `Icon` | one 24×24 stroke set, `currentColor` | static |
| `Loading` | skeleton rows, `role="status"` | honors prefers-reduced-motion |
| `ErrorBox` | message + optional retry | normal |
| `Blank` | empty-state card with optional action | static |
| `Confirm` / `ask()` | one dialog, themed | open/closed, confirm/cancel |
