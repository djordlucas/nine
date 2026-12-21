import { describe, expect, it } from "vitest";

import { Channel } from "../util/channel.js";
import { newRunnerSupervisor, type runnerSupervisor } from "./runner_supervisor.js";

// Port of internal/runtime/runner_supervisor_test.go.

// spawnCounter hands out a stable spawn fn per key whose call count is
// tracked. A spawned child stays alive until stopped, then reports its exit
// on the channel the supervisor watches.
class spawnCounter {
  byKey = new Map<string, { v: number }>();

  forKey(key: string) {
    let n = this.byKey.get(key);
    if (n === undefined) {
      n = { v: 0 };
      this.byKey.set(key, n);
    }
    return async (): Promise<[stop: () => void, exit: import("../util/channel.js").Channel<Error | null>, err: Error | null]> => {
      n!.v++;
      const ch = new Channel<Error | null>(1);
      let stopped = false;
      const stop = () => {
        if (!stopped) {
          stopped = true;
          void ch.send(new Error("stopped"));
        }
      };
      return [stop, ch, null];
    };
  }

  spawns(key: string): number {
    return this.byKey.get(key)?.v ?? 0;
  }
}

// P2 (adr/wasm-agent-tools.md §10): killing one agent's runner process leaves
// the other agents' runners serving, and the dead one is respawned by the
// supervision loop.
describe("runnerSupervisor", () => {
  it("respawns a killed runner and leaves others serving", async () => {
    const s: runnerSupervisor = newRunnerSupervisor();
    const spawns = new spawnCounter();

    const [ha] = await s.acquire("agent-a", spawns.forKey("agent-a"));
    const [hb] = await s.acquire("agent-b", spawns.forKey("agent-b"));
    expect(await s.count()).toBe(2);
    // Every acquire spawns a fresh supervised runner — the agent module serves
    // one task per process, so handles are not shared across calls.
    const [ha2, err2] = await s.acquire("agent-a", spawns.forKey("agent-a"));
    expect(err2).toBeNull();
    expect(ha2).not.toBe(ha);
    expect(spawns.spawns("agent-a")).toBe(2);

    // Kill agent-a's current runner: the supervisor must respawn it and must
    // not touch agent-b's.
    const ra = await s.mu.withLock(() => s.runners.get("agent-a")!);
    void ra.exitCh!.send(new Error("killed"));

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (spawns.spawns("agent-a") >= 3 && (await s.alive("agent-a")) && (await s.alive("agent-b"))) {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(spawns.spawns("agent-a")).toBeGreaterThanOrEqual(3);
    expect(await s.alive("agent-b")).toBe(true);
    expect(spawns.spawns("agent-b")).toBe(1);
    // The exit event reached the driving handle of the killed runner.
    const got = await Promise.race([
      ha2!.exitCh.recv().then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);
    expect(got).toBe(true);
    const bExit = await Promise.race([
      hb!.exitCh.recv().then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 100)),
    ]);
    expect(bExit).toBe(false);

    await s.release("agent-a");
    await s.release("agent-b");
    expect(await s.count()).toBe(0);
  }, 10_000);

  // A crash-looping runner is given up on after the restart budget, not spun
  // forever.
  it("gives up after max restarts", async () => {
    const s = newRunnerSupervisor();
    let spawns = 0;
    await s.acquire("looper", async () => {
      spawns++;
      const ch = new (await import("../util/channel.js")).Channel<Error | null>(1);
      void ch.send(new Error("boom")); // exits immediately
      return [() => {}, ch, null];
    });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (!(await s.alive("looper")) && spawns >= 4) {
        return;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`supervisor did not give up: alive=${await s.alive("looper")} spawns=${spawns}`);
  }, 10_000);
});
