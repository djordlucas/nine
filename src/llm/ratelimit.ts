import { log } from "../util/logger.js";
import { abortError, type Provider, type Request, type Response } from "./provider.js";

// RateLimitError is a provider refusing a request for its rate limit (HTTP
// 429). It passes: the Queue waits and sends the request again, honouring the
// provider's Retry-After when it gives one.
export class RateLimitError extends Error {
  provider: string;
  // retryAfterMs is the wait the provider asked for, in milliseconds; zero
  // when it named none. (Go: RetryAfter time.Duration → ms.)
  retryAfterMs: number;
  // detail is the provider's own message, when it sent one.
  detail: string;

  constructor(provider: string, retryAfterMs: number, detail: string) {
    let msg = `${provider}: HTTP 429 rate limited`;
    if (detail !== "") msg += ": " + detail;
    super(msg);
    this.name = "RateLimitError";
    this.provider = provider;
    this.retryAfterMs = retryAfterMs;
    this.detail = detail;
  }
}

// parseHTTPTime parses an HTTP date. Go's http.ParseTime accepts RFC 1123
// (TimeFormat), RFC 850 and ANSI C; Date.parse covers those in V8.
function parseHTTPTime(v: string): Date | null {
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t);
}

// retryAfter reads a response's Retry-After header, in seconds or as an HTTP
// date, and returns zero when it is missing or unreadable. The result is in
// milliseconds (Go returned a time.Duration).
export function retryAfter(h: { get(name: string): string | null }, now: Date): number {
  const v = h.get("Retry-After") ?? "";
  if (v === "") return 0;
  // strconv.Atoi accepts an optional sign followed by digits.
  if (/^[+-]?\d+$/.test(v)) {
    const secs = parseInt(v, 10);
    if (secs > 0) return secs * 1000;
  }
  const at = parseHTTPTime(v);
  if (at !== null && at.getTime() > now.getTime()) return at.getTime() - now.getTime();
  return 0;
}

// rateLimitWaitsMs are the Queue's waits (in ms) before each retry of a
// rate-limited request, when the provider names none: about two minutes in
// all, enough for a per-minute token window to roll over.
// Exported for parity with Go's package-internal tests, which shorten them.
export const rateLimitWaitsMs = [5_000, 15_000, 30_000, 60_000];

// maxRateLimitWaitMs caps a provider's Retry-After, so a provider asking for
// an hour fails the request rather than holding a slot that long.
// (2 * time.Minute in ms.)
export const maxRateLimitWaitMs = 120_000;

// asRateLimitError is the TS equivalent of errors.As(err, &rl): it unwraps
// the cause chain looking for a RateLimitError.
function asRateLimitError(err: unknown): RateLimitError | null {
  let e: unknown = err;
  while (e instanceof Error) {
    if (e instanceof RateLimitError) return e;
    e = e.cause;
  }
  return null;
}

// completeRetryingRateLimits runs one request, sending it again after each
// rate-limit refusal, up to waitsMs.length times. The request holds its slot while
// it waits: the limit is the provider's, so another request would be refused
// too. Nothing has streamed when a 429 comes back, so a retry repeats nothing.
// Exported for parity with Go's package-internal tests.
export async function completeRetryingRateLimits(
  signal: AbortSignal | undefined,
  p: Provider,
  req: Request,
  waitsMs: number[],
  sleep: (signal: AbortSignal | undefined, waitMs: number) => Promise<void>,
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await p.complete(signal, req);
    } catch (err) {
      const rl = asRateLimitError(err);
      if (rl === null || attempt >= waitsMs.length) throw err;
      let wait = waitsMs[attempt]!;
      if (rl.retryAfterMs > 0) {
        wait = Math.min(rl.retryAfterMs, maxRateLimitWaitMs);
      }
      log.warn("llm rate limited; retrying", "provider", rl.provider, "attempt", attempt + 1, "of", waitsMs.length, "wait", wait);
      // A cancelled wait ends the request with the abort error.
      await sleep(signal, wait);
    }
  }
}

// sleepCtx waits for waitMs, or until the signal aborts (rejecting with the
// abort error, Go's ctx.Err()). Exported for parity with Go's package-internal
// tests.
export function sleepCtx(signal: AbortSignal | undefined, waitMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError(signal));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, waitMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
