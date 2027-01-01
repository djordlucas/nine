# ADR — Web UI redesign (quality pass)

**Status:** Implemented (2026-12-31), phases 1–4 on `ui/redesign`, PR to `ui/agents-layout` · **Related:** `adr/web-ui.md` (the contract this keeps),
`docs/web-ui.md` (behavior), `web2/src/tokens.css` (the token contract)

---

## 1. Problem

The UI is functionally complete — every section works, is live, and is tested — but it does
not look or feel like one product. The look was assembled incrementally per section, so:

- **No shared component kit.** Buttons, inputs, chips, cards and empty states are global
  classes bolted onto `tokens.css` (`.button`, `.card`, `.muted`, …) plus per-page CSS
  modules that each re-style the same things differently. There is no `Button`, `Field`,
  `Chip` component to compose.
- **Monolithic pages.** `Builder.tsx` is 1625 lines, `Chat.tsx` 1333, `Chat.module.css`
  alone 1499. Pages own their lists, forms, pop-ups and media queries, so a fix in one
  place must be repeated in five.
- **Uneven application of the tokens.** Shadows, borders, radii and spacing are applied
  ad hoc: some cards have hard offset shadows, some only borders; hover states exist in
  some modules and not others; focus rings come from one global rule but components
  override it inconsistently.
- **Weak hierarchy.** Everything is monospace at similar sizes; titles, metadata and
  actions compete. The chat header in particular grew into a cramped two-row strip of
  icon-only buttons with tiny labels.
- **Scattered responsive rules.** Each module carries its own `@media (max-width: 767px)`
  block; phone behavior is a per-page afterthought rather than a layout property.
- **Small icon set** (one 62-line `Icon.tsx`), so many actions are text-only or emoji-free
  but unlabeled.

The user-visible symptom: it works, but it does not feel high quality.

## 2. Goal

Make the UI read as one designed product while keeping every behavior:

- Same routes, same API calls, same live updates — **no backend changes**, no new sections,
  no feature additions. This is a presentation-layer refactor.
- Keep the brutalist identity mandated by `adr/web-ui.md` §7 ("square-ish boxes with hard
  shadows, ink for actions and selections, one accent, mono for code") and the token
  contract ("the variable names are the contract; only the values changed").
- Every section rebuilt on the same primitives, verified with Playwright at 1440×900 and
  390×844, light and dark, with zero console errors, plus the existing vitest suites.

## 3. Decisions

| Decision | Choice | Rejected |
|---|---|---|
| Approach | Design-system-first: tokens → component kit → layout primitives → rebuild each section on them | Per-section visual tweaks; a CSS framework |
| Look | Free to leave brutalism (operator override, 2026-12-31); token variable names stay per §7, values and look may change | Keeping hard shadows as a requirement |
| Component kit | New primitives in `web2/src/components/`: `Button` (variants: primary/secondary/ghost/danger/icon), `Icon` (expanded set), `Field` (label+input+select+textarea), `Chip`/`Badge`, `Card`, `EmptyState`, `Spinner`, `Tabs`/`SectionNav`, `Dialog` (existing Confirm), `Popover` | Styling globals per page; a component library |
| Tokens | Extend `tokens.css` with semantic layers: `--surface`/`--surface-2`/`--border`/`--ink` stay; add elevation scale (`--shadow-sm/md/lg` kept), spacing scale already exists, add `--danger/--ok/--warn` usage rules, one radius scale, one focus ring | Renaming tokens (breaks the §7 contract) |
| Layout primitives | `Shell` (header + content + phone tab bar) stays; add `Page` (title row + actions + body), reuse `Split` for every list-beside-detail, `SectionNav` for sub-tabs (Agents/Goals, Builder, System, Data) | Per-page scaffolding |
| Visual refinement | Softer borders, consistent radii, restrained shadows (shadow only on interactive/raised elements), clearer type hierarchy (same mono family, stronger weight/size contrast), state colors reserved for state chips, one accent | New fonts/colors wholesale; dropping brutalism |
| Icons | Grow `Icon.tsx` to cover every action used in the UI (currently ~30 glyphs) | Icon font / external assets |
| Responsive | One breakpoint strategy in the layout primitives (767px), pages declare layout intent (split→stack) instead of ad-hoc media queries | Per-module media queries |
| Verification | Playwright matrix per phase: 7 sections × {light, dark} × {1440×900, 390×844}, screenshots reviewed, no console/page errors, no horizontal overflow; vitest suites green; bundle ≤ current size (≈87 KB gzip JS) | Manual eyeballing only |
| Scope guard | Presentation only. If a section needs an API change to look right, it waits | Backend changes in this branch |

## 4. Plan

| Phase | Delivers | Exit criteria |
|---|---|---|
| 0 | This ADR on branch `ui/redesign` (off `ui/agents-layout`) | ADR merged to branch |
| 1 | Token layer cleanup + component kit (`Button`, `Icon`, `Field`, `Chip`, `Card`, `EmptyState`, `Spinner`, `Tabs`) with unit tests; globals in `tokens.css` become thin aliases over the kit | kit tested, existing pages still render (shimmed) |
| 2 | Layout primitives: `Shell` polish, `Page`, `Split`, `SectionNav`; migrate section scaffolding | all 7 sections use them; Playwright matrix green |
| 3 | Section rebuilds, biggest first: Chat/Agents (header, message list, composer, roster), Builder, Data, System, Inbox, Dashboard, Journal | each section: matrix green, screenshots reviewed, no behavior change |
| 4 | Cross-cutting polish: focus/hover/active consistency, reduced-motion, phone pass, dark-theme contrast check, bundle size | full matrix green, vitest green, bundle within budget |
| 5 | Docs: `docs/web-ui.md` updated where behavior notes changed; PR against `ui/agents-layout` | PR review |

## 5. Risks

| Risk | Mitigation |
|---|---|
| Regressions in live behavior (SSE, WebSocket chat) | Phases 3–4 change markup/classes only; vitest component tests + Playwright live checks (send a message, watch a turn) after each section |
| Branch drift vs `ui/agents-layout` | Rebase regularly; the branch carries no backend changes, so conflicts should be rare |
| "Redesign" creeping into feature work | Scope guard above; anything needing API changes is noted in the ADR's open questions and deferred |
| Screenshot review is subjective | Compare against the phase-0 baseline screenshots committed under `web2/e2e/shots/` (or reviewed in PR) |

## 5b. Skill input (ui-skills, loaded 2026-12-31)

Loaded via `npx ui-skills` (3 max for a redesign): `diego3g/craft-system`,
`agentsorg/design-engineering`, `matomusha/spacing`. Their rules adopted for this branch:

- Every colour is a token; one icon set; every interactive component gets a full states
  matrix (normal, hover, pressed, focus, disabled, loading, selected) — not ad-hoc states.
- Hover subtler than selected; selecting never changes font weight; placeholders lighter
  than muted text; focus ring keyboard-only; loading keeps the element's exact size.
- At most one primary action per screen.
- Spacing on a 4-based scale (4, 8, 12, 16, 24, 32, 48), steps named by meaning, set once in
  layout tokens (one `gap` per container), not per element; rows touch — row height is the
  rhythm, only new groups get space.
- Any change to a shared piece lists every screen it touches before it propagates.
- Reviews use the Before | After | Why format against the `web2/e2e/shots/` baselines.

**Constraint lifted by the operator (2026-12-31, later message):** the brutalist look is
*not* binding — "the current UI views, components, layout can all change as well". So the
`adr/web-ui.md` §7 visual contract (hard offset shadows, square-ish boxes) is a starting
point, not a requirement; the redesign may move away from brutalism entirely if the design
calls for it. What still holds from §7 is only the *code* contract: the token variable
names in `tokens.css` stay stable (values may change), and styling stays own-CSS on tokens.
Consequently `craft-system`'s defaults apply unmodified: shadows only on floating things at
two strengths, hover subtler than selected, etc.

## 6. Open questions — resolved

- Chat header: **single row** (title + connection chip left, ghost icon actions right,
  phone keeps the menu). Implemented in phase 3a.
- Accent stays `#ff4d00` / `#ff5c1a` dark; chips carry the state colours.
- Dashboard tiles stay link-tiles, rebuilt as kit Cards with semantic Chips.

## 7. As built

| Phase | Result |
|---|---|
| 1 | Kit: `Button`, `Field`, `Chip`/`Badge`, `Card`, barrel `index.ts`, states-matrix README, 9 unit tests; Icon +5 glyphs |
| 2 | `Page` + `SectionNav` primitives; all tabbed sections and Dashboard/Inbox/Journal on them |
| 3 | Chat header single-row on kit; Dashboard tiles as Cards/Chips; Inbox summary Chips + kit Buttons; Goals and Agents actions on kit Buttons |
| 4 | tokens.css globals unified with the kit: no offset shadows on cards/buttons (shadows only on floating elements), radius-lg cards, ring focus; 36-shot matrix per phase in `web2/e2e/shots/phase{2,3,4}` |
| 5 | Look swap (operator: "modern and clean, not dull, not toy-like"): new palette in tokens.css (quiet neutral canvas, hairline borders, deeper accent `#e8490f`/`#ff5c1a`), system sans for UI text with mono kept for code, radius 10/14px, soft shadows only on floating elements, normal-case headings, accent-tinted selected states instead of solid ink blocks; all module CSS swept to 1px hairlines |

Verified each phase: web2 vitest 84/84, backend untouched and green, Playwright matrix
(9 routes × light/dark × 1440×900/390×844, shots in `web2/e2e/shots/phase{2,3,4,5}`) with zero console errors and no phone overflow.
Bundle ~87 KB gzip JS, within the §7 budget.
