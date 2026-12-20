# ninev2 porting conventions

This repo is a faithful TypeScript/Node.js port of the Go project at
`/Users/jordangiroux/projects/nine` (READ-ONLY — never modify it; read it as
the spec). Do not add features, do not redesign; port behavior 1:1.

## Layout

- `src/<pkg>/…` mirrors `internal/<pkg>/…`; `src/cmd/<name>/…` mirrors `cmd/<name>/…`.
- One Go file → one TS file where practical (same base name).
- `web2/` is the web UI copied as-is from the Go repo (do not port it).

## Language / module rules

- TypeScript strict, ESM (`"type": "module"`, `module: NodeNext`): **relative
  imports must end in `.js`** (`import { x } from "./types.js"`).
- Go `Foo` exported → TS `Foo` (types/consts) or `foo`/`newFoo` (functions).
- Go struct fields that cross the wire keep the **exact json tag names**
  (snake_case) as TS property names, and `omitempty` → optional `?`.
  Internal (non-wire) structs use camelCase.
- `json.RawMessage` → `unknown` (holds the parsed JSON value; JSON.stringify
  re-embeds it raw, same as Go).
- `[]byte` crossing JSON → base64 `string` on the wire; in memory use
  `Uint8Array` and encode/decode at the boundary (`Buffer.from(b).toString("base64")`).
- `time.Time` → `Date` in memory; ISO/RFC3339 string on the wire (JSON).
  Unix millis stay `number`. Durations: Go `time.Duration` → **number of
  nanoseconds** is error-prone; use milliseconds as `number` and name the
  field `…Ms` unless the Go field is already millis.
- Errors: `throw new Error(...)`; `fmt.Errorf("...%w", err)` →
  `` new Error(`...: ${err.message}`) `` (or `cause`).
- nil pointer / nil slice → `null` / `undefined` per context; Go nil slice
  marshals to `null` in JSON — keep that (do not coerce to `[]`).

## Concurrency

- goroutine → fire-and-forget async function or `void promise`.
- Go channel → `Channel<T>` from `src/util/channel.js` (send/recv/close).
- `sync.Mutex` → `Mutex` from `src/util/mutex.js` (`await m.withLock(fn)`).
- `sync.WaitGroup` → `WaitGroup` from `src/util/waitgroup.js`.
- `context.Context` → Node `AbortSignal` where cancellation matters.

## Stdlib mapping

- `net` unix sockets → `node:net` (`net.connect(path)` / `net.createServer`).
- `bufio.Scanner` line protocol → `LineReader` in `src/protocol/client.ts`
  (newline-delimited JSON, 64 MiB cap).
- `database/sql` + modernc sqlite → `better-sqlite3` (sync API, same call
  shapes: `db.prepare(sql).run/get/all`).
- `encoding/json` → `JSON.parse/stringify`.
- BurntSushi/toml → `smol-toml` (`parse` / `stringify`).
- yaml.v3 → `yaml` (`parse` / `stringify`).
- coder/websocket → `ws`.
- `os/exec` → `node:child_process` (`spawn`/`execFile`); `Setsid` →
  `spawn(..., { detached: true, stdio: "ignore" })` + `unref()`.
- `slog` → `src/util/logger.js` (`log.info("msg", { k: v })` style via
  key-value pairs: `log.info("msg", "key", value, ...)`).
- `crypto/rand` / `uuid` → `node:crypto` (`randomUUID`, `randomBytes`).
- `os`, `path/filepath` → `node:fs`, `node:path` (mind `filepath.Join` →
  `path.join`, but workspace paths in nine are slash-based — check the Go code).

## Async I/O rule

Every method that does I/O is `async` in TS even when the Go original is
synchronous (sockets, DB via better-sqlite3 is sync and stays sync, fs →
`fs/promises`).

## Fidelity

- Keep comments that explain *why* (port them), drop Go-build-tag noise.
- Keep wire formats byte-compatible in meaning: same JSON field names, same
  newline-delimited framing, same message types, same file formats (sqlite
  schemas, journal, nine.toml).
- When Go does something subtle (retries, backoff, sentinel values like
  `"--all"`, prefix-match ID resolution), port the subtlety, not just the
  happy path.
- Tests: Go `*_test.go` → vitest `*.test.ts` when porting tests; eval tests
  live in `tests/evals` (ported separately).

## Verification

- `npx tsc --noEmit` must pass for the files you touch (other packages may
  still be missing while the port is in progress — that's expected; filter
  errors to your own paths).
- Run `node --experimental-strip-types` is NOT needed; build with
  `npm run build` when everything exists.
