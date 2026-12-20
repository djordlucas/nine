# web2 — Nine UI v2 (brutalist)

The second web UI. Same stack as `web/` (preact + vite + openapi-fetch +
preact-iso) so both ship in one binary; served when `nine.toml` sets
`[webui] ui = "v2"` (default `"v1"`, which keeps serving `web/`).

Builds into `../internal/webui2/dist`, embedded by `internal/webui2`.

- `npm run dev` — dev server on :5173, proxying `/api` and `/ws` to :8080
- `npm run build` — regenerate the API types and build into the embed dir
- `npm test` — unit tests, including `src/api/coverage.test.ts`, which fails
  if an operation in `internal/api/openapi.yaml` is neither used by the UI
  nor listed with a reason in `src/api/unused.ts`

Style: brutalist — paper/ink, one accent (`#ff4d00`), 2px rules, square
corners, hard offset shadows, monospace. Tokens in `src/tokens.css`; the
variable names are the contract shared with the components.
