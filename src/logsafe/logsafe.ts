import { Buffer } from "node:buffer";

// Package logsafe prepares untrusted strings for log records. It lives on its
// own because the need is not one subsystem's: request fields, config keys and
// command-line arguments all reach a log line from outside the process.

// maxLogValueLen caps a single logged value. A user agent or path is
// attacker-sized, and an unbounded one turns a log line into a payload.
const maxLogValueLen = 256;

// value prepares an untrusted string for a log record.
//
// Control characters are removed rather than escaped. A newline or carriage
// return in a request path is how a forged log line gets written — the
// attacker supplies the line break and then a plausible-looking record of
// their own. slog's handlers already quote values, so this is defence in
// depth rather than the only barrier, but it holds whatever handler is
// configured and it satisfies the taint analysis that flagged these call
// sites (gosec G706).
//
// The value is truncated to maxLogValueLen, with an ellipsis marking that it
// was cut so a reader does not mistake the tail for the whole.
export function value(s: string): string {
  // C0 controls and DEL. Anything printable, including UTF-8 beyond
  // ASCII, is kept: the risk here is line structure, not character set.
  // (Go's strings.Map drops these runes; a for..of over code points is the
  // same walk, and unpaired surrogates surface as U+FFFD just as Go's
  // decoder surfaces RuneError.)
  let out = "";
  for (const r of s) {
    const cp = r.codePointAt(0)!;
    if (cp < 0x20 || cp === 0x7f) continue;
    out += r;
  }
  // Go's len(s) and s[:maxLogValueLen] count and slice BYTES, so truncate on
  // the UTF-8 encoding, not on JS string length (UTF-16 code units). If the
  // cut lands mid-rune, Go keeps the raw partial bytes in the string and its
  // JSON encoder emits U+FFFD for them — decoding the byte slice here does
  // exactly the same.
  const bytes = Buffer.from(out, "utf8");
  if (bytes.length > maxLogValueLen) {
    return bytes.subarray(0, maxLogValueLen).toString("utf8") + "…";
  }
  return out;
}
