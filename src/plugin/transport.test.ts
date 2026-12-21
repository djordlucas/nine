import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { contextWithRequestID } from "../mcp/requestid.js";
import { newManager, type Manager, type Plugin } from "./manager.js";

const testplugin = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../dist/plugin/testplugin/main.js",
);

// startStdio spawns binaryPath directly (no interpreter), so the stdio test
// needs an executable wrapper script around the Node fixture.
function executableTestplugin(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-stdio-"));
  const wrapper = path.join(dir, "testplugin");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${testplugin}" "$@"\n`, { mode: 0o755 });
  return wrapper;
}

const started: Array<[Plugin, Manager]> = [];
afterEach(async () => {
  for (const [p, m] of started.splice(0)) {
    await m.stop(p).catch(() => {});
  }
});

// callN issues n concurrent "sleep" calls and returns the wall-clock duration.
async function callN(m: Manager, p: Plugin, n: number): Promise<number> {
  const start = Date.now();
  const errs = await Promise.allSettled(
    Array.from({ length: n }, () => m.call(undefined, p, "sleep", {})),
  );
  for (const e of errs) {
    if (e.status === "rejected") throw e.reason;
  }
  return Date.now() - start;
}

// The unix-socket HTTP transport is concurrent, so N concurrent calls to a
// 150ms sleep handler complete in roughly one sleep, not N×.
describe("transport concurrency", () => {
  it("unix-socket HTTP is unbounded", async () => {
    const m = newManager("");
    const p = await m.start(testplugin);
    started.push([p, m]);

    const n = 6;
    const elapsed = await callN(m, p, n);
    // One sleep is 150ms; serial would be ~900ms. Allow generous slack.
    expect(elapsed).toBeLessThan(450);
  });

  // The stdio transport is serial by construction (max_concurrent 1 — one
  // client-side write lock owns the stream), so the same calls serialize and
  // wall time grows to roughly N× one sleep.
  it("stdio is capped at one in-flight call", async () => {
    const m = newManager("");
    const p = await m.startStdio(executableTestplugin());
    started.push([p, m]);

    const n = 6;
    const elapsed = await callN(m, p, n);
    // Serialized: ~6×150ms = 900ms. Require clearly more than the unbounded case.
    expect(elapsed).toBeGreaterThanOrEqual(600);
  });

  // A call whose deadline fires mid-handler returns promptly — the signal is
  // carried per request, so the daemon stops waiting even though the (150ms)
  // sleep handler keeps running.
  it("cancels near the deadline", async () => {
    const m = newManager("");
    const p = await m.start(testplugin);
    started.push([p, m]);

    const signal = AbortSignal.timeout(30);
    const start = Date.now();
    const err = await m.call(signal, p, "sleep", {}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect(Date.now() - start).toBeLessThan(120);
  });

  // A trace ID set on the call signal reaches the plugin over the socket
  // transport — daemon signal → X-Nine-Request-ID header → handler.
  it("propagates the trace ID", async () => {
    const m = newManager("");
    const p = await m.start(testplugin);
    started.push([p, m]);

    const signal = contextWithRequestID(undefined, "trace-abc-123");
    const r = await m.call(signal, p, "traceid", {});
    expect(r.output).toBe("trace-abc-123");
  });

  // A plugin that exits mid-call fails that call and any follow-up call, and
  // the manager reports the failure without crashing the host.
  it("isolates a crashed plugin", async () => {
    const m = newManager("");
    const p = await m.start(testplugin);
    started.push([p, m]);

    const err1 = await m.call(undefined, p, "crash", {}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err1).not.toBeNull();
    // The connection is gone; a follow-up call also errors cleanly (no hang).
    const err2 = await m.call(undefined, p, "sleep", {}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err2).not.toBeNull();
  });
});
