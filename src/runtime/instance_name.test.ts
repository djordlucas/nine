import { describe, expect, it } from "vitest";

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { providerFunc, type Provider, type Request, type Response } from "../llm/provider.js";
import { newDaemon } from "./daemon.js";
import { InternalAgent } from "./agents.js";
import {
  DefaultInstanceName,
  daemonResolveInstanceName,
  instanceNameKV,
  randomInstanceName,
  sanitizeInstanceName,
  type InstanceNameStore,
} from "./instance_name.js";
import { dial, makeFactory, seqProvider, startDaemon } from "./harness.test.js";
import "./index.js";

// Port of internal/runtime/instance_name_test.go.

// fakeKV is an in-memory InstanceNameStore for testing name resolution.
class fakeKV implements InstanceNameStore {
  data = new Map<string, string>();
  get(key: string): [string, boolean] {
    return [this.data.get(key) ?? "", this.data.has(key)];
  }
  set(key: string, value: string): void {
    this.data.set(key, value);
  }
  getOnly(key: string): string {
    return this.get(key)[0];
  }
}

const resp = (text: string): Response => ({
  text,
  toolCalls: null,
  stopReason: "end_turn",
  thinkingUsed: false,
  usage: { inputTokens: 0, outputTokens: 0 },
});

async function eventually(ms: number, cond: () => boolean): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return cond();
}

function newDaemonForTest() {
  const a = new InternalAgent();
  a.build = makeFactory(seqProvider([]));
  return newDaemon(path.join(mkdtempSync(path.join(tmpdir(), "nine-inst-")), "s.sock"), a, null);
}

describe("sanitizeInstanceName", () => {
  it("trims, quotes, newlines and bounds", () => {
    const cases: Array<[string, string]> = [
      ["Atlas", "Atlas"],
      ['"Cobalt Fox"', "Cobalt Fox"],
      ["  spaced  ", "spaced"],
      ["first line\nsecond line", "first line"],
      ["Name: Willow.", "Name: Willow"], // trailing period stripped
      ["", ""],
      ["   ", ""],
      ["x".repeat(60), "x".repeat(32)],
    ];
    for (const [input, want] of cases) {
      expect(sanitizeInstanceName(input), JSON.stringify(input)).toBe(want);
    }
  });

  it("randomInstanceName is already sanitized", () => {
    const name = randomInstanceName();
    expect(name).toContain("-");
    expect(sanitizeInstanceName(name)).toBe(name);
  });
});

describe("resolveInstanceName", () => {
  it("lets the config win without persisting", async () => {
    const d = newDaemonForTest();
    const store = new fakeKV();
    const provider = providerFunc((_s, _r: Request): Promise<Response> => {
      throw new Error("provider called despite a configured instance name");
    });

    daemonResolveInstanceName(d, undefined, "Sentinel", store, provider);

    expect(d.instanceName()).toBe("Sentinel");
    expect(store.getOnly(instanceNameKV)).toBe("");
  });

  it("reuses a persisted name", async () => {
    const d = newDaemonForTest();
    const store = new fakeKV();
    store.set(instanceNameKV, "Willow");
    const provider = providerFunc((_s, _r: Request): Promise<Response> => {
      throw new Error("provider called despite a persisted instance name");
    });

    daemonResolveInstanceName(d, undefined, "", store, provider);

    expect(d.instanceName()).toBe("Willow");
  });

  it("generates and persists a fresh name", async () => {
    const d = newDaemonForTest();
    const store = new fakeKV();
    const provider: Provider = providerFunc((_s, _r: Request): Promise<Response> => Promise.resolve(resp("  Cobalt Fox\n")));

    daemonResolveInstanceName(d, undefined, "", store, provider);

    // The placeholder is applied synchronously; the real name arrives async.
    const initial = d.instanceName();
    expect(initial === DefaultInstanceName || initial === "Cobalt Fox").toBe(true);

    expect(await eventually(2000, () => d.instanceName() === "Cobalt Fox")).toBe(true);
    expect(store.getOnly(instanceNameKV)).toBe("Cobalt Fox");
  });

  it("falls back to a random name when the LLM fails", async () => {
    const d = newDaemonForTest();
    const store = new fakeKV();
    const provider: Provider = providerFunc((_s, _r: Request): Promise<Response> => Promise.reject(new Error("llm down")));

    daemonResolveInstanceName(d, undefined, "", store, provider);

    // A random adjective-noun fallback is generated and persisted.
    expect(
      await eventually(2000, () => {
        const v = store.getOnly(instanceNameKV);
        return v !== "" && v !== DefaultInstanceName && v.includes("-");
      }),
    ).toBe(true);
    const got = d.instanceName();
    expect(got).not.toBe("");
    expect(got).not.toBe(DefaultInstanceName);
  });
});

describe("instance name over the wire", () => {
  it("is delivered on connect", async () => {
    const [d, sock] = await startDaemon(makeFactory(seqProvider([])), null, null);
    d.setInstanceName("Atlas");

    const c = await dial(sock);

    // new_conversation carries the instance name.
    const [, , instanceName] = await c.newConversationInteractive(true);
    expect(instanceName).toBe("Atlas");
  });
});
