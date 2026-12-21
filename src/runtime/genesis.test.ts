import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import { ProcessLive, ProcessRunning } from "../memory/processes.js";
import { GenesisRole, GenesisSession, runGenesis, type GenesisOptions, type GenesisTurns } from "./genesis.js";
import type { RoleParams } from "./daemon.js";
import type { TurnOptions } from "./agent_worker.js";
import { feedText } from "./live_harness.test.js";

// Port of internal/runtime/genesis_test.go.

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), "nine-genesis-"));
  tmpDirs.push(d);
  return d;
}

// genesisSentinel is the private constant in genesis.ts, checked the way the
// Go test reaches the unexported symbol from inside the package.
const genesisSentinel = "genesis/_done";

// fakeGenesis answers genesis's turns from a script; on the turn named by
// writeOn it records a running process Nine wrote, as a tool_write would.
class fakeGenesis implements GenesisTurns {
  store: Store;
  replies: string[];
  errs: Map<number, Error>;
  writeOn: number;
  // failOn makes the written process fail, as a broken program would;
  // fixOn makes it run, as a fixed one would.
  failOn: number;
  fixOn: number;
  texts: string[] = [];

  constructor(store: Store, replies: string[], opts: { errs?: Map<number, Error>; writeOn?: number; failOn?: number; fixOn?: number } = {}) {
    this.store = store;
    this.replies = replies;
    this.errs = opts.errs ?? new Map();
    this.writeOn = opts.writeOn ?? 0;
    this.failOn = opts.failOn ?? 0;
    this.fixOn = opts.fixOn ?? 0;
  }

  async processTurn(_signal: AbortSignal | undefined, id: string, p: RoleParams, text: string, _opt: TurnOptions): Promise<[reply: string, tokens: number]> {
    this.texts.push(text);
    const n = this.texts.length;
    if (id !== GenesisSession || p.role !== GenesisRole || p.process) {
      throw new Error("wrong session");
    }
    const err = this.errs.get(n);
    if (err) {
      throw err;
    }
    if (n === this.writeOn) {
      this.store.generatedToolWrite({ name: "digest", description: "", source: "x", live: true, probation: true, call_count: 0, version: 0 }, "");
      this.store.processUpsertDefinition({
        id: "gen:digest",
        tool: "digest",
        mode: ProcessLive,
        state: "",
        session_id: "gen:digest",
        generated: true,
        owner: true,
      });
      this.store.processSetState("gen:digest", ProcessRunning);
    }
    if (n === this.failOn) {
      this.store.processFail("gen:digest", "cannot read /work/notes (TypeError)", new Date(), ProcessRunning);
    }
    if (n === this.fixOn) {
      this.store.processRecovered("gen:digest");
      this.store.generatedToolProve("digest", 0);
    }
    return [this.replies[Math.min(n, this.replies.length) - 1]!, 0];
  }
}

function genesisDoc(): string {
  const p = path.join(tempDir(), "genesis.md");
  writeFileSync(p, "# Wren\n\nKeep a daily digest of the notes folder.", "utf8");
  return p;
}

// Genesis gives the document, keeps going while the session is not done,
// survives a failed turn, and ends when it says GENESIS DONE with a process
// running — then never runs again in this store.
describe("RunGenesis", () => {
  it("runs until done", async () => {
    const store = await openTestStore();
    const f = new fakeGenesis(store, ["Writing the digest process.", "", "Written.", "All written. GENESIS DONE"], {
      writeOn: 3,
      fixOn: 4,
      errs: new Map([[2, new Error("llm: stream cut")]]),
    });
    const doc = genesisDoc();
    const opt: GenesisOptions = { processRoles: ["process"], verifyMs: 1000, pollMs: 10 };
    const ok = await runGenesis(undefined, f, store, doc, opt);
    expect(ok).toBe(true);
    expect(f.texts.length).toBe(4);
    expect(f.texts[0]).toContain("Keep a daily digest");
    expect(f.texts[2]).toContain("stream cut");
    const feed = feedText(store);
    expect(feed).toContain("Genesis done");
    expect(feed).toContain("gen:digest");

    const again = new fakeGenesis(store, ["GENESIS DONE"]);
    const ok2 = await runGenesis(undefined, again, store, doc, {});
    expect(ok2).toBe(false);
    expect(again.texts.length).toBe(0);
  });

  // Saying GENESIS DONE with nothing running is not done; a genesis that does
  // not finish within its turns is reported and not marked, so it runs again.
  it("does not finish", async () => {
    const store = await openTestStore();
    const f = new fakeGenesis(store, ["GENESIS DONE"]);
    const doc = genesisDoc();
    const opt: GenesisOptions = { turns: 3, verifyMs: 50, pollMs: 10 };
    let threw: Error | null = null;
    try {
      await runGenesis(undefined, f, store, doc, opt);
    } catch (err) {
      threw = err as Error;
    }
    expect(threw).not.toBeNull();
    expect(f.texts.length).toBe(3);
    expect(f.texts[1]).toContain("no process you wrote is running");
    expect(feedText(store)).toContain("did not finish in 3 turns");
    const [, done] = store.get(genesisSentinel);
    expect(done).toBe(false);
  });

  // GENESIS DONE is not accepted while a process genesis wrote fails when it
  // runs: its error comes back as the next turn, and genesis ends once the fix
  // has run.
  it("hands back what fails", async () => {
    const store = await openTestStore();
    const f = new fakeGenesis(store, ["Written. GENESIS DONE", "Fixed the path. GENESIS DONE"], {
      writeOn: 1,
      failOn: 1,
      fixOn: 2,
    });
    const ok = await runGenesis(undefined, f, store, genesisDoc(), { verifyMs: 1000, pollMs: 10 });
    expect(ok).toBe(true);
    expect(f.texts.length).toBe(2);
    expect(f.texts[1]).toContain("gen:digest: cannot read /work/notes");
  });
});
