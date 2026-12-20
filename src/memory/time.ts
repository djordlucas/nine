// Ported from internal/memory/time.go.

// timeLayout is the one and only on-disk timestamp format.
//
// Every property of it is load-bearing, because SQLite compares TEXT bytewise —
// `ORDER BY created_at` and `stored_at < ?` are string comparisons:
//
//	fixed width       a variable-width format breaks ordering outright.
//	                  time.RFC3339Nano trims trailing zeros, so "…:05Z" sorts
//	                  *after* "…:05.5Z" ('Z' > '.'). Every value must be the
//	                  same length.
//	always UTC        likewise: a mix of "Z" and "+02:00" would sort by offset
//	                  text rather than by instant.
//	microseconds      matches the resolution of the TIMESTAMPTZ columns this
//	                  replaces. Second resolution would collapse rows written in
//	                  a loop and make `ORDER BY created_at` non-deterministic,
//	                  which several tests depend on.
//	RFC3339-parseable time.Parse(time.RFC3339, …) accepts it, so the existing
//	                  expires_at parsing in hitl.go keeps working unchanged.
//
// This is the Go layout string; writeTime below implements it (Date has no
// Go-style layouts).
export const timeLayout = "2006-01-02T15:04:05.000000Z07:00";

// nowExpr is the DDL default for a timestamp column: the exact shape writeTime
// produces, so a value defaulted by SQL sorts correctly against one written by
// Go. strftime's %f stops at milliseconds, hence the three literal trailing
// zeros — without them a SQL-written value would be 23 characters against Go's
// 27, and two timestamps in the same millisecond would compare on the wrong
// byte. strftime('now') is UTC.
//
// The default is a safety net only: every write path supplies the value
// explicitly via writeTime or nowText.
export const nowExpr = `(strftime('%Y-%m-%dT%H:%M:%f000Z','now'))`;

// writeTime renders t for storage. Every timestamp bound as a query argument
// must go through here — see checkArgs (db.ts) for what happens otherwise.
//
// Go: t.UTC().Format(timeLayout). Date#toISOString is always UTC and exactly
// millisecond-precision, so appending "000" pads to the fixed microsecond width
// timeLayout demands ("2026-08-04T12:34:56.789Z" → "2026-08-04T12:34:56.789000Z").
export function writeTime(t: Date): string {
  return t.toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");
}

// nowText renders the current instant for storage.
export function nowText(): string {
  return writeTime(new Date());
}

// parseStoredTime converts a stored timestamp back to a Date. Everything
// nine writes goes through writeTime, so a parse failure means a hand-edited
// row: report the zero time rather than failing an otherwise-good read.
//
// The zero time is an Invalid Date here — Number.isNaN(d.getTime()) is the
// equivalent of Go's t.IsZero().
export function parseStoredTime(s: string): Date {
  const t = new Date(s);
  return Number.isNaN(t.getTime()) ? new Date(NaN) : t;
}
