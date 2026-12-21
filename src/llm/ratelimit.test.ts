import { describe, expect, it } from "vitest";
import type { Provider, Request, Response } from "./provider.js";
import { completeRetryingRateLimits, maxRateLimitWaitMs, RateLimitError, retryAfter, sleepCtx } from "./ratelimit.js";

// A rate-limited request is sent again after each wait, the provider's
// Retry-After winning over the default and capped; it fails once the waits run
// out, and any other error is returned at once.
describe("completeRetryingRateLimits", () => {
  it("retries rate limits with the provider's Retry-After winning and capped", async () => {
    const waited: number[] = [];
    const sleep = async (_signal: AbortSignal | undefined, d: number): Promise<void> => {
      waited.push(d);
    };
    const waits = [1_000, 2_000, 3_000];

    const refusals = [
      new RateLimitError("p", 0, ""),
      new RateLimitError("p", 7_000, ""),
      new RateLimitError("p", 3_600_000, ""),
    ];
    let n = 0;
    const p: Provider = {
      async complete(): Promise<Response> {
        if (n < refusals.length) {
          throw refusals[n++]!;
        }
        return { text: "ok" } as unknown as Response;
      },
    };
    const resp = await completeRetryingRateLimits(undefined, p, {} as Request, waits, sleep);
    expect(resp.text).toBe("ok");
    // The second wait is the provider's 7s; the third is capped at maxRateLimitWait.
    expect(waited).toEqual([1_000, 7_000, maxRateLimitWaitMs]);

    // A provider that never stops fails once the waits run out.
    const always: Provider = {
      async complete(): Promise<Response> {
        throw new RateLimitError("p", 0, "");
      },
    };
    waited.length = 0;
    const err = await completeRetryingRateLimits(undefined, always, {} as Request, waits, sleep).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RateLimitError);
    expect(waited).toHaveLength(waits.length);

    // Any other error is returned at once.
    const other = new Error("bad request");
    let calls = 0;
    const failing: Provider = {
      async complete(): Promise<Response> {
        calls++;
        throw other;
      },
    };
    const err2 = await completeRetryingRateLimits(undefined, failing, {} as Request, waits, sleep).catch(
      (e: unknown) => e,
    );
    expect(err2).toBe(other);
    expect(calls).toBe(1);
  });

  it("ends a cancelled wait with the abort error", async () => {
    const ctl = new AbortController();
    ctl.abort();
    const p: Provider = {
      async complete(): Promise<Response> {
        throw new RateLimitError("p", 0, "");
      },
    };
    const err = await completeRetryingRateLimits(
      ctl.signal,
      p,
      {} as Request,
      [3_600_000],
      sleepCtx,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("context canceled"); // Go ctx.Err()
  });
});

describe("retryAfter", () => {
  it("reads seconds and HTTP dates", () => {
    const now = new Date(Date.UTC(2026, 9, 22, 12, 0, 0)); // 2026-10-22 12:00 UTC
    const cases: Array<[string, number]> = [
      ["", 0],
      ["30", 30_000],
      ["-3", 0],
      ["soon", 0],
      ["Thu, 22 Oct 2026 12:01:00 GMT", 60_000],
      ["Thu, 22 Oct 2026 11:00:00 GMT", 0],
    ];
    for (const [v, want] of cases) {
      const h = new Map<string, string>();
      if (v !== "") h.set("Retry-After", v);
      const get = (name: string): string | null => h.get(name) ?? null;
      expect(retryAfter({ get }, now)).toBe(want);
    }
  });
});
