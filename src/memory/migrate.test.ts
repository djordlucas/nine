import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { db, hasTable, open } from "./db.js";
import type { Store } from "./db.js";
import { migrate, migrations, schemaVersion, type migrationStep } from "./migrate.js";
import { hasColumnTx, hasTableTx } from "./migrate.js";
import { JobBackendPlugin } from "./jobs.js";
import { ProcessLive, ProcessRunning, ProcessStopped } from "./processes.js";
import "./goals.js";
import "./processes.js";
import "./jobs.js";
import "./capabilities.js";

// Port of internal/memory/migrate_test.go.
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmpPath(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-migrate-"));
  dirs.push(dir);
  return path.join(dir, "nine.db");
}

// openRaw opens a bare better-sqlite3 connection, bypassing open (and
// therefore initSchema), so a test can shape a database the way an older
// binary left it.
function openRaw(p: string): Database.Database {
  return new Database(p);
}

function versionAt(p: string): number {
  const w = openRaw(p);
  try {
    const row = w.prepare(`PRAGMA user_version`).get() as { user_version: number };
    return row.user_version;
  } finally {
    w.close();
  }
}

function hasColumn(p: string, table: string, column: string): boolean {
  const w = openRaw(p);
  try {
    const cols = w.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return cols.some((c) => c.name === column);
  } finally {
    w.close();
  }
}

async function openStore(p: string): Promise<Store> {
  const s = await open(p);
  return s;
}

describe("migration steps are well formed", () => {
  it("have unique names and functions", () => {
    const seen = new Set<string>();
    migrations.forEach((m, i) => {
      expect(m.name, `migrations[${i}]`).not.toBe("");
      expect(seen.has(m.name), `duplicate name ${m.name}`).toBe(false);
      seen.add(m.name);
      expect(typeof m.fn, `migrations[${i}] (${m.name})`).toBe("function");
    });
  });
});

describe("fresh database", () => {
  it("is stamped at the current version", async () => {
    const p = tmpPath();
    const store = await openStore(p);
    store.close();

    expect(versionAt(p)).toBe(schemaVersion());
    expect(hasColumn(p, "tools", "lockfile")).toBe(true);
  });

  it("has no reflections table and no session_plans", async () => {
    const p = tmpPath();
    const store = await openStore(p);
    store.close();

    const w = openRaw(p);
    try {
      const n1 = w.prepare(`SELECT count(*) c FROM sqlite_master WHERE type='table' AND name='reflections'`).get() as { c: number };
      expect(n1.c).toBe(0);
      const n2 = w.prepare(`SELECT count(*) c FROM sqlite_master WHERE type='table' AND name='session_plans'`).get() as { c: number };
      expect(n2.c).toBe(0);
    } finally {
      w.close();
    }
  });

  it("does not create goals.subtree; re-opening is safe", async () => {
    const p = tmpPath();
    const store = await openStore(p);
    store.close();
    expect(hasColumn(p, "goals", "subtree")).toBe(false);

    const store2 = await openStore(p);
    store2.close();
  });
});

describe("legacy database missing lockfile", () => {
  it("gains the column with rows kept at the default", async () => {
    const p = tmpPath();
    const w = openRaw(p);
    w.exec(`CREATE TABLE tools (
			name         TEXT PRIMARY KEY,
			description  TEXT NOT NULL DEFAULT '',
			input_schema TEXT NOT NULL DEFAULT '{}',
			source       TEXT NOT NULL DEFAULT '',
			capabilities TEXT NOT NULL DEFAULT '{}'
		)`);
    w.exec(`INSERT INTO tools (name) VALUES ('legacy_tool')`);
    w.exec(`PRAGMA user_version = 1`);
    w.close();

    expect(hasColumn(p, "tools", "lockfile")).toBe(false);

    const store = await openStore(p);
    store.close();

    expect(hasColumn(p, "tools", "lockfile")).toBe(true);
    expect(versionAt(p)).toBe(schemaVersion());

    // The existing row survives, with the column's default rather than NULL.
    const w2 = openRaw(p);
    try {
      const lockfile = w2.prepare(`SELECT lockfile FROM tools WHERE name = 'legacy_tool'`).get() as { lockfile: string };
      expect(lockfile.lockfile).toBe("{}");
    } finally {
      w2.close();
    }
  });
});

describe("migration idempotence and version guards", () => {
  it("re-opening does not re-run steps or move the version", async () => {
    const p = tmpPath();
    for (let i = 0; i < 3; i++) {
      const store = await openStore(p);
      store.close();
      expect(versionAt(p)).toBe(schemaVersion());
    }
  });

  it("refuses a database newer than the binary without touching it", async () => {
    const p = tmpPath();
    const store = await openStore(p);
    store.close();

    const w = openRaw(p);
    w.exec(`PRAGMA user_version = ${schemaVersion() + 5}`);
    w.close();

    await expect(open(p)).rejects.toThrow(/newer than this binary/);
    // The version is left alone: refusing must not rewrite the header.
    expect(versionAt(p)).toBe(schemaVersion() + 5);
  });
});

describe("step atomicity", () => {
  it("rolls a failed step back with its version bump", async () => {
    const p = tmpPath();
    const store = await openStore(p);
    store.close();

    const before = schemaVersion();
    const failing: migrationStep = {
      name: "failing_step",
      fn: (q) => {
        // Write first, then fail: the write must be rolled back too.
        q.exec(`CREATE TABLE should_not_survive (x TEXT)`);
        throw new Error("step exploded");
      },
    };
    migrations.push(failing);
    try {
      const w = openRaw(p);
      const d = new db(w, w);
      try {
        expect(() => migrate(d, before)).toThrow(/failing_step/);
        expect(() => migrate(d, before)).toThrow(/step exploded/);

        const row = w.prepare(`PRAGMA user_version`).get() as { user_version: number };
        const v = row.user_version;
        expect(v).toBe(before);
        const row2 = w.prepare(
          `SELECT count(*) c FROM sqlite_master WHERE type = 'table' AND name = 'should_not_survive'`,
        ).get() as { c: number };
        const n = row2.c;
        expect(n).toBe(0);
      } finally {
        w.close();
      }
    } finally {
      migrations.pop();
    }
  });

  it("runs a step only for versions below the target", async () => {
    const p = tmpPath();
    const store = await openStore(p);
    store.close();

    let ran = 0;
    const before = schemaVersion();
    const counted: migrationStep = {
      name: "counted_step",
      fn: () => {
        ran++;
      },
    };
    migrations.push(counted);
    try {
      const w = openRaw(p);
      const d = new db(w, w);
      try {
        migrate(d, before);
        expect(ran).toBe(1);

        // The database is at the new target now; a second pass has nothing to do.
        migrate(d, schemaVersion());
        expect(ran).toBe(1);
      } finally {
        w.close();
      }
    } finally {
      migrations.pop();
    }
  });
});

describe("reflections drop (C5)", () => {
  it("drops the table from a database that has one", async () => {
    const p = tmpPath();
    const w = openRaw(p);
    w.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY)`);
    w.exec(`CREATE TABLE reflections (id TEXT PRIMARY KEY, ran_at TEXT, summary TEXT)`);
    w.exec(`INSERT INTO reflections (id, summary) VALUES ('r1', 'old reflection')`);
    w.exec(`PRAGMA user_version = 2`);
    w.close();

    const store = await openStore(p);
    store.close();

    const w2 = openRaw(p);
    try {
      const row = w2.prepare(`SELECT count(*) c FROM sqlite_master WHERE type='table' AND name='reflections'`).get() as { c: number };
      const n = row.c;
      expect(n).toBe(0);
    } finally {
      w2.close();
    }
    expect(versionAt(p)).toBe(schemaVersion());
  });
});

describe("goal subtree drop (C6)", () => {
  it("drops the column and derives the subtree from parent_id", async () => {
    const p = tmpPath();
    const w = openRaw(p);
    w.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY)`);
    w.exec(`CREATE TABLE goals (
			id          TEXT PRIMARY KEY,
			description TEXT NOT NULL DEFAULT '',
			status      TEXT NOT NULL DEFAULT 'active',
			subtree     TEXT NOT NULL DEFAULT '[]',
			parent_id   TEXT,
			parent_type TEXT,
			created_at  TEXT NOT NULL DEFAULT '',
			updated_at  TEXT NOT NULL DEFAULT ''
		)`);
    w.exec(`INSERT INTO goals (id, description, subtree, parent_id)
	                VALUES ('root', 'a goal', '["stale-entry"]', NULL)`);
    w.exec(`INSERT INTO goals (id, description, parent_id, parent_type)
	                VALUES ('child', 'a child', 'root', 'goal')`);
    w.exec(`PRAGMA user_version = 3`);
    w.close();

    const store = await openStore(p);
    try {
      expect(hasColumn(p, "goals", "subtree")).toBe(false);

      // The rows are intact, and the edge that replaces the column still
      // resolves — including for a parent whose stored subtree lied.
      const g = store.goalGet("root")!;
      expect(g).not.toBeNull();
      expect(g.description).toBe("a goal");
      expect(g.subtree).toEqual(["child"]);
    } finally {
      store.close();
    }
  });
});

function assertPursueProcess(store: Store, goalID: string): void {
  const [p, found] = store.processGet(`goal:${goalID}`);
  expect(found, "the plan did not become a process").toBe(true);
  expect(p.tool).toBe("pursue");
  expect(p.mode).toBe(ProcessLive);
  expect(p.session_id).toBe(goalID);
  expect(p.goal_id).toBe(goalID);
  expect(p.owner).toBe(true);
  expect(p.state).toBe(ProcessRunning);
}

describe("session plans carry to processes", () => {
  it("carries a version-4 stages plan", async () => {
    const p = tmpPath();
    const stored = `[{"name":"pursue","kind":"pursue","status":"active"}]`;
    const w = openRaw(p);
    w.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY)`);
    w.exec(`CREATE TABLE session_plans (
			id         TEXT PRIMARY KEY,
			status     TEXT NOT NULL DEFAULT 'active',
			stages     TEXT NOT NULL DEFAULT '[]',
			created_at TEXT NOT NULL DEFAULT '',
			updated_at TEXT NOT NULL DEFAULT ''
		)`);
    w.exec(`INSERT INTO session_plans (id, status, stages) VALUES ('a1','active','${stored}')`);
    w.exec(`PRAGMA user_version = 4`);
    w.close();

    const store = await openStore(p);
    try {
      assertPursueProcess(store, "a1");
    } finally {
      store.close();
    }
  });

  it("carries a version-5 aspects plan", async () => {
    const p = tmpPath();
    const stored = `[{"name":"pursue","kind":"pursue","status":"active"}]`;
    const w = openRaw(p);
    w.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY)`);
    w.exec(`CREATE TABLE session_plans (
			id         TEXT PRIMARY KEY,
			status     TEXT NOT NULL DEFAULT 'active',
			aspects    TEXT NOT NULL DEFAULT '[]',
			created_at TEXT NOT NULL DEFAULT '',
			updated_at TEXT NOT NULL DEFAULT ''
		)`);
    w.exec(`INSERT INTO session_plans (id, status, aspects) VALUES ('a1','active','${stored}')`);
    w.exec(`PRAGMA user_version = 5`);
    w.close();

    const store = await openStore(p);
    try {
      assertPursueProcess(store, "a1");
    } finally {
      store.close();
    }
  });

  it("carries a version-14 plan with routines into role, delegation and reflect", async () => {
    const p = tmpPath();
    const w = openRaw(p);
    w.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY)`);
    w.exec(`CREATE TABLE session_plans (
			id         TEXT PRIMARY KEY,
			status     TEXT NOT NULL DEFAULT 'active',
			routines   TEXT NOT NULL DEFAULT '[]',
			created_at TEXT NOT NULL DEFAULT '',
			updated_at TEXT NOT NULL DEFAULT ''
		)`);
    w.exec(`INSERT INTO session_plans (id, routines) VALUES ('sec-watch',
			'[{"name":"pursue","kind":"pursue","status":"active","config":{"schedule":"0 9 * * 1-5","role":"monitor","delegates":true}},
			  {"name":"idle-reflection","kind":"idle-reflection","status":"active","config":{"idle_interval_seconds":1800}}]')`);
    w.exec(`INSERT INTO session_plans (id, routines) VALUES ('later',
			'[{"name":"pursue","kind":"pursue","status":"paused","config":{"idle_interval_seconds":300}}]')`);
    w.exec(`INSERT INTO session_plans (id, routines) VALUES ('self-reflection',
			'[{"name":"idle-reflection","kind":"idle-reflection","status":"active","config":{"idle_interval_seconds":21600,"role":"reflection"}}]')`);
    w.exec(`PRAGMA user_version = 14`);
    w.close();

    const store = await openStore(p);
    try {
      const [owner, ofound] = store.processGet("goal:sec-watch");
      expect(ofound).toBe(true);
      expect(owner.role).toBe("monitor");
      expect(owner.delegates).toBe(true);
      expect(owner.schedule).toBe("0 9 * * 1-5");
      expect(owner.state).toBe(ProcessRunning);

      const [attached, afound] = store.processGet("reflect:sec-watch");
      expect(afound).toBe(true);
      expect(attached.tool).toBe("reflect");
      expect(attached.owner).toBe(false);
      expect(attached.session_id).toBe("sec-watch");
      expect(attached.interval_secs).toBe(1800);

      const [paused, pfound] = store.processGet("goal:later");
      expect(pfound).toBe(true);
      expect(paused.state).toBe(ProcessStopped);
      expect(paused.stopped_by).toBe("goal");

      expect(store.processGet("goal:self-reflection")[1]).toBe(false);

      const w2 = openRaw(p);
      try {
        const row3 = w2.prepare(`SELECT count(*) c FROM sqlite_master WHERE type='table' AND name='session_plans'`).get() as { c: number };
        const n = row3.c;
        expect(n).toBe(0);
      } finally {
        w2.close();
      }
    } finally {
      store.close();
    }
  });
});

describe("plugin jobs migration", () => {
  it("survives in-flight rows into the generalized jobs table", async () => {
    const p = tmpPath();
    const w = openRaw(p);
    w.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY)`);
    w.exec(`CREATE TABLE plugin_jobs (
			handle        TEXT PRIMARY KEY,
			plugin        TEXT NOT NULL,
			tool          TEXT NOT NULL,
			plugin_job_id TEXT NOT NULL,
			owner_id      TEXT NOT NULL DEFAULT '',
			state         TEXT NOT NULL DEFAULT 'running',
			ack           TEXT NOT NULL DEFAULT '',
			progress      TEXT NOT NULL DEFAULT '',
			output        TEXT NOT NULL DEFAULT '',
			spill_path    TEXT NOT NULL DEFAULT '',
			error         TEXT NOT NULL DEFAULT '',
			created_at    TEXT NOT NULL DEFAULT '',
			updated_at    TEXT NOT NULL DEFAULT '',
			finished_at   TEXT
		)`);
    w.exec(`INSERT INTO plugin_jobs
			(handle, plugin, tool, plugin_job_id, owner_id, state, ack, progress, created_at, updated_at)
			VALUES ('job_old', 'downloader', 'download_file', 'pj-1', 'agent-7', 'running', 'started', '41%', '2026-01-01T00:00:00.000000Z', '2026-01-01T00:00:00.000000Z')`);
    w.exec(`PRAGMA user_version = 6`);
    w.close();

    const store = await openStore(p);
    try {
      const [j, found] = store.jobGet("job_old");
      expect(found).toBe(true);
      expect(j.backend).toBe(JobBackendPlugin);
      expect(j.backend_ref).toBe("pj-1");
      expect(j.plugin).toBe("downloader");
      expect(j.tool).toBe("download_file");
      expect(j.owner_id).toBe("agent-7");
      expect(j.state).toBe("running");
      expect(j.ack).toBe("started");
      expect(j.progress).toBe("41%");

      // The old table is gone, so nothing writes to it by accident afterwards.
      expect(hasTable(store.db, "plugin_jobs")).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe("capability tables migration", () => {
  it("creates them empty on a database missing them", async () => {
    const p = tmpPath();
    const w = openRaw(p);
    w.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY)`);
    w.exec(`PRAGMA user_version = 11`);
    w.close();

    const store = await openStore(p);
    try {
      expect(hasTableTx(store.db, "capability_requests")).toBe(true);
      expect(hasTableTx(store.db, "capability_grants")).toBe(true);
      expect(versionAt(p)).toBe(schemaVersion());

      // Usable, not merely present.
      store.capabilityRequestCreate("r1", "c1", "t", "net.http", "", "");
      expect(store.capabilityGrantList() ?? []).toHaveLength(0);
    } finally {
      store.close();
    }
  });
});

describe("standing tools migration", () => {
  it("becomes processes with wake_agent as report_to", async () => {
    const p = tmpPath();
    const w = openRaw(p);
    w.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY)`);
    w.exec(`CREATE TABLE standing_tools (
			id            TEXT PRIMARY KEY,
			tool          TEXT NOT NULL,
			args          TEXT NOT NULL DEFAULT '{}',
			interval_secs INTEGER NOT NULL DEFAULT 0,
			schedule      TEXT NOT NULL DEFAULT '',
			state         TEXT NOT NULL DEFAULT 'running',
			cursor        TEXT NOT NULL DEFAULT '',
			calls         INTEGER NOT NULL DEFAULT 0,
			cycles        INTEGER NOT NULL DEFAULT 0,
			failures      INTEGER NOT NULL DEFAULT 0,
			last_error    TEXT NOT NULL DEFAULT '',
			last_call_at  TEXT NOT NULL DEFAULT '',
			next_at       TEXT NOT NULL DEFAULT '',
			generated     INTEGER NOT NULL DEFAULT 0,
			wake_agent    TEXT NOT NULL DEFAULT '',
			created_at    TEXT NOT NULL DEFAULT '',
			updated_at    TEXT NOT NULL DEFAULT ''
		)`);
    w.exec(`INSERT INTO standing_tools (id, tool, interval_secs, state, cycles, wake_agent)
			VALUES ('when:sec-watch', 'cve_scan', 10, 'stopped', 7, 'sec-watch')`);
    w.exec(`PRAGMA user_version = 12`);
    w.close();

    const store = await openStore(p);
    try {
      const [p2, found] = store.processGet("when:sec-watch");
      expect(found).toBe(true);
      expect(p2.tool).toBe("cve_scan");
      expect(p2.interval_secs).toBe(10);
      expect(p2.state).toBe(ProcessStopped);
      expect(p2.cycles).toBe(7);
      expect(p2.report_to).toBe("sec-watch");
    } finally {
      store.close();
    }
  });
});
