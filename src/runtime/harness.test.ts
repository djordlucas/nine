import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { InternalAgent } from "./agents.js";
import { newDaemon, type Daemon, type LoopFactory, type NotifStore, type CheckpointStore } from "./daemon.js";
import "./index.js";
import { newSQLEventSink } from "./eventsink.js";
import { newLoop } from "../agent/loop.js";
import { newDispatcher } from "../agent/dispatcher.js";
import { newBuilder } from "../context/builder.js";
import { PriorityConversation, providerFunc, type Provider, type Request, type Response } from "../llm/provider.js";
import { newQueue } from "../llm/queue.js";
import { Client } from "../protocol/client.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import { newRoleRegistry } from "./roles.js";
import type { Store } from "../memory/db.js";

// Port of internal/runtime/daemon_test.go's test helpers, shared by every
// runtime suite the way the Go package's _test.go files share them.

// finalResp is a finished turn's response.
export function finalResp(text: string): Response {
  return { text, toolCalls: null, stopReason: "end_turn", thinkingUsed: false, usage: { inputTokens: 0, outputTokens: 0 } };
}

// seqProvider cycles through responses.
export function seqProvider(responses: Response[]): Provider {
  let i = 0;
  return providerFunc((_signal, _req) => {
    const idx = i++;
    if (idx >= responses.length) {
      return Promise.resolve(finalResp("done"));
    }
    return Promise.resolve(responses[idx]!);
  });
}

// makeFactory returns a LoopFactory backed by the given provider.
export function makeFactory(provider: Provider): LoopFactory {
  const builder = newBuilder({ budget: 100_000 });
  const queue = newQueue(provider, 4);
  const dispatcher = newDispatcher();
  return (agentID: string, p: { role?: string }) =>
    newLoop(
      { role: p.role, systemCore: "test agent", priority: PriorityConversation },
      builder,
      queue,
      dispatcher,
    );
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

// startDaemon starts a daemon on a temp socket and returns it and the socket
// path. macOS limits Unix socket paths to 104 bytes, so we use the tmpdir,
// not a per-test directory tree.
export async function startDaemon(
  factory: LoopFactory,
  ckpt: CheckpointStore | null,
  notif: NotifStore | null,
): Promise<[Daemon, string]> {
  const dir = mkdtempSync(path.join(tmpdir(), "nine-test"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const sockPath = path.join(dir, "s.sock");
  const a = new InternalAgent();
  a.build = factory;
  a.notifications = notif;
  const d = newDaemon(sockPath, a, ckpt);
  const ctrl = new AbortController();
  cleanups.push(() => {
    ctrl.abort();
    void d.stop();
  });
  void d.start(ctrl.signal).catch(() => {});
  // Poll until the socket is available.
  for (let i = 0; i < 500; i++) {
    const ok = await new Promise<boolean>((resolve) => {
      const conn = net.connect(sockPath, () => {
        conn.destroy();
        resolve(true);
      });
      conn.on("error", () => resolve(false));
    });
    if (ok) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  return [d, sockPath];
}

// dial creates a client connected to sockPath.
export async function dial(sockPath: string): Promise<Client> {
  const c = await Client.connect(sockPath);
  cleanups.push(() => c.close());
  return c;
}

// operatorHarness is a daemon over a real store, with a process store and a
// journal, so the operator verbs run end to end through the socket.
export async function operatorHarness(provider: Provider): Promise<[Store, string]> {
  const store = await openTestStore();
  const [d, sock] = await startDaemon(makeFactory(provider), null, null);
  (d.agent as InternalAgent).roleInfos = () => newRoleRegistry(store, "").roleInfos();
  d.configureMemory(store);
  d.configureProcesses(store, null);
  d.setEventSink(newSQLEventSink(store, null));
  return [store, sock];
}

// The file is a helper library the other runtime suites import; this keeps
// vitest from reporting it as a test file with no suite.
describe("runtime test harness", () => {
  it("builds a scripted provider", () => {
    const p = seqProvider([finalResp("a")]);
    void p;
    expect(true).toBe(true);
  });
});
