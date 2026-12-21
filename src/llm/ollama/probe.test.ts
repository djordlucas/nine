import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { newProvider } from "./ollama.js";

// newProvider types as the plain LlmProvider; the ollama adapter additionally
// implements ThinkingAware, which these tests exercise.
type ThinkingProbe = ReturnType<typeof newProvider> & {
  supportsThinking(signal: AbortSignal | undefined): Promise<boolean>;
};

const probeBackoffMs = 2_000; // the port's probeBackoff, mirrored for the wait

// An inconclusive probe must not stand as a verdict: a Nine that starts before
// Ollama is up has to pick the capability up later rather than report a
// thinking model as incapable for the rest of its life.
describe("supportsThinking probe", () => {
  it("retries after a failed probe, paced by the backoff, then caches", async () => {
    let probes = 0;
    const s = await new Promise<{ url: string; close: () => void }>((resolve) => {
      const srv = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          probes++;
          if (probes === 1) {
            res.writeHead(503);
            res.end();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(`{"capabilities":["completion","thinking"]}`);
        });
      });
      srv.listen(0, "127.0.0.1", () =>
        resolve({
          url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
          close: () => srv.close(),
        }),
      );
    });
    try {
      const p = newProvider("qwen3", s.url, 0, true, 0) as unknown as ThinkingProbe;
      expect(await p.supportsThinking(undefined)).toBe(false); // the probe is failing

      // Inside the backoff window the retry is suppressed.
      await p.supportsThinking(undefined);
      expect(probes).toBe(1);

      await new Promise((r) => setTimeout(r, probeBackoffMs + 100));
      expect(await p.supportsThinking(undefined)).toBe(true); // Ollama now answers

      // The answer is now known, so it is cached without re-probing.
      const before = probes;
      expect(await p.supportsThinking(undefined)).toBe(true);
      expect(probes).toBe(before);
    } finally {
      s.close();
    }
  });

  it("ignores the caller's cancellation: the capability belongs to the model", async () => {
    const s = await new Promise<{ url: string; close: () => void }>((resolve) => {
      const srv = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(`{"capabilities":["completion","thinking"]}`);
        });
      });
      srv.listen(0, "127.0.0.1", () =>
        resolve({
          url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
          close: () => srv.close(),
        }),
      );
    });
    try {
      const ctl = new AbortController();
      ctl.abort();
      const p = newProvider("qwen3", s.url, 0, true, 0) as unknown as ThinkingProbe;
      expect(await p.supportsThinking(ctl.signal)).toBe(true);
    } finally {
      s.close();
    }
  });
});
