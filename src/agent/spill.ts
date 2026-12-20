// Port of internal/agent/spill.go (helpers and constants; the Dispatcher
// methods SetSpill/SetMaxOutputTokens/capOrSpill live with the Dispatcher class
// in dispatcher.ts so this module stays a leaf of the import graph).

import { log } from "../util/logger.js";

/**
 * SpillPathPrefix is the reserved file-store namespace that over-cap tool
 * output is written to. It is daemon-owned: no tool writes
 * under it (see RegisterMemoryTools) so a spill is always exactly what a tool
 * returned, never something the model composed. Nothing under this prefix is
 * embedded into the vector pool either, so a spilled blob can never be
 * pull-surfaced into a later turn's context — it enters context only when the
 * model explicitly reads it back.
 */
export const SpillPathPrefix = "spill/";

/**
 * SpillFn persists the full output of an over-cap tool call and returns the
 * file-store path it was written to. A non-nil error makes the dispatcher fall
 * back to plain truncation, so a spill failure degrades rather than failing the
 * tool call (R-DISP.2).
 */
export type SpillFn = (signal: AbortSignal | undefined, toolName: string, output: string) => Promise<string> | string;

/**
 * spilledPreviewChars is how much of the output the preview keeps when the
 * spill SUCCEEDED — far less than the cap, deliberately.
 *
 * The cap is sized for the pre-spill world, where truncation had to keep as
 * much as possible because everything past the cut was destroyed. Once the full
 * output is in the store, the remainder is one tool call away, so a large
 * preview stops being insurance and becomes pure cost — and an actively harmful
 * one: a live 12B model handed 8 KB of newline-escaped digits lost track of the
 * request entirely and answered "no specific task was provided in your prompt."
 * A small preview plus a clear pointer leaves room for the task to survive.
 *
 * When the spill FAILS the full cap still applies (see capOrSpill in
 * dispatcher.ts): there the data really is being discarded, so keeping as much
 * as possible is right.
 */
export const spilledPreviewChars = 1536;

/**
 * spilledHeadFraction splits the spilled preview between head and tail. The
 * tail gets a third — enough for the closing structure, errors, and totals that
 * a head-only cut would lose.
 */
export const spilledHeadFraction = 2.0 / 3.0;

/** runeCount is Go's utf8.RuneCountInString. */
export function runeCount(s: string): number {
  // Spreading iterates code points; a lone surrogate counts as one, matching
  // Go counting each invalid byte as one RuneError.
  return [...s].length;
}

/**
 * spillPreview renders the over-cap output as a leading banner, a head slice, a
 * short elision marker, and a tail slice.
 *
 * The tail matters: errors, totals, and closing structure live at the end of a
 * long output, and a head-only cut throws exactly that away.
 *
 * The banner leads rather than sitting only at the elision point, because the
 * head can be several thousand characters — a model reading top-down would
 * otherwise consume a wall of data before learning it was truncated or that the
 * rest is retrievable. Stating it first is what makes the preview actionable.
 *
 * The two slices together total previewChars, so the preview's context cost is
 * bounded and predictable. Counts are in characters, matching the unit
 * read_file's offset/limit address, so the model can slice the remainder
 * without a unit conversion.
 */
export function spillPreview(output: string, previewChars: number, path: string): string {
  const head = clipHead(output, Math.trunc(previewChars * spilledHeadFraction));
  // Go: previewChars-len(head) — len() is bytes, not characters.
  const tail = clipTail(output, previewChars - Buffer.byteLength(head, "utf8"));
  const total = runeCount(output);
  const headChars = runeCount(head);
  const tailChars = runeCount(tail);

  // The instructions name tools to CALL, with their arguments spelled out as
  // arguments. An earlier revision wrote them as function signatures —
  // "read_file(path, offset, limit)" — and live models responded by writing
  // code (a Python snippet, a JSON fragment) instead of issuing a tool call.
  // Phrasing shapes behavior here, so keep it imperative and tool-shaped.
  const banner =
    `[nine: this output was ${total} characters — too large to show in full.\n` +
    "The COMPLETE output is saved in the memory file store at this path:\n" +
    `    ${path}\n` +
    `Below you see only the first ${headChars} characters and the last ${tailChars}; the middle is missing.\n` +
    "If what you need is not visible below, do NOT guess and do NOT write code —\n" +
    "call one of these tools now:\n" +
    "  * file_search_text — set query to the text you are looking for and path to\n" +
    "    the path above, to find where it occurs in the full output.\n" +
    "  * read_file — set path to the path above, plus offset and limit, to read\n" +
    "    one window of the full output at a time.\n" +
    "You can also give the path above to another tool's *_ref argument to hand it\n" +
    "the entire content without reading it yourself.]\n\n";

  const marker = `\n\n[... ${total - headChars - tailChars} characters elided ...]\n\n`;

  return banner + head + marker + tail;
}

/**
 * clipHead returns the longest prefix of s at most n bytes long that does not
 * split a UTF-8 rune.
 */
export function clipHead(s: string, n: number): string {
  const b = Buffer.from(s, "utf8");
  if (b.length <= n) {
    return s;
  }
  let end = n;
  while (end > 0 && !runeStart(b[end]!)) {
    end--;
  }
  return b.subarray(0, end).toString("utf8");
}

/**
 * clipTail returns the longest suffix of s at most n bytes long that does not
 * split a UTF-8 rune.
 */
export function clipTail(s: string, n: number): string {
  const b = Buffer.from(s, "utf8");
  if (b.length <= n) {
    return s;
  }
  let i = b.length - n;
  while (i < b.length && !runeStart(b[i]!)) {
    i++;
  }
  return b.subarray(i).toString("utf8");
}

/** runeStart is Go's utf8.RuneStart: a byte that begins a rune, not a continuation. */
function runeStart(b: number): boolean {
  return (b & 0xc0) !== 0x80;
}

/** logSpillFailure is the graceful-degradation warning capOrSpill emits when the sink fails. */
export function logSpillFailure(toolName: string, outputLen: number, err: unknown): void {
  log.warn("tool output spill failed, truncating instead", "tool", toolName, "bytes", outputLen, "err", err);
}

/** logSpill is the info line capOrSpill emits after a successful spill. */
export function logSpill(toolName: string, outputLen: number, path: string): void {
  log.info("tool output spilled", "tool", toolName, "bytes", outputLen, "path", path);
}
