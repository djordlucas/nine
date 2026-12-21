import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { newTextMsg } from "../protocol/messages.js";
import { TypeSessionDelete, TypeSessionsList, type Msg } from "../protocol/types.js";
import { selfReflectionAgent } from "./handlers_admin.js";
import { apiServerAt, doReq, errReply, scriptedDaemon, textReply } from "./helpers.test.js";

// Port of internal/api/admin_endpoints_test.go.
describe("list reflections", () => {
  it("asks the daemon for the self-reflection session and keeps concluded turns", async () => {
    let asked: Msg | undefined;
    const sock = scriptedDaemon((m) => {
      asked = m;
      const at = "2026-10-15T09:00:00Z";
      return textReply("session_events", [
        { type: "turn_start", ts: at, turn: 1 },
        { type: "turn_end", ts: at, turn: 1, payload: { result: "I keep notes tidy." } },
        { type: "turn_end", ts: at, turn: 2, payload: { error: "timeout" } },
        { type: "turn_end", ts: at, turn: 3, payload: { result: "" } },
      ]);
    });
    const base = await apiServerAt(sock);

    const w = await doReq(base, "GET", "/api/v1/reflections");
    expect(w.status).toBe(200);
    expect(asked!.agent_id).toBe(selfReflectionAgent);

    const got = w.json() as { agent: string; data: Array<{ text: string; turn: number }> };
    expect(got.agent).toBe(selfReflectionAgent);
    expect(got.data).toHaveLength(1);
    expect(got.data[0]!.text).toBe("I keep notes tidy.");

    await doReq(base, "GET", "/api/v1/reflections?agent=sec-watch");
    expect(asked!.agent_id).toBe("sec-watch");
  });
});

describe("sessions roster and delete", () => {
  it("lists sessions and deletes only by the exact id", async () => {
    let deleted = "";
    const sock = scriptedDaemon((m) => {
      switch (m.type) {
        case TypeSessionsList:
          return textReply(TypeSessionsList, [
            { id: "abc123", status: "idle", age_seconds: 60, events: 12 },
            { id: "goal:g1", status: "running", protected: true },
          ]);
        case TypeSessionDelete:
          deleted = m.agent_id ?? "";
          return [newTextMsg(TypeSessionDelete, `deleted ${m.agent_id} — 12 rows`)];
        default:
          return errReply(`unexpected ${m.type}`);
      }
    });
    const base = await apiServerAt(sock);

    const roster = await doReq(base, "GET", "/api/v1/sessions");
    expect(roster.status).toBe(200);
    expect(roster.text).toContain("goal:g1");

    const one = await doReq(base, "GET", "/api/v1/sessions/abc123");
    expect(one.status).toBe(200);

    // A prefix the daemon would resolve is not the session's id over HTTP.
    const prefix = await doReq(base, "DELETE", "/api/v1/sessions/abc");
    expect(prefix.status).toBe(404);
    expect(deleted).toBe("");

    const del = await doReq(base, "DELETE", "/api/v1/sessions/abc123");
    expect(del.status).toBe(200);
    expect(deleted).toBe("abc123");
    expect(del.text).toContain("12 rows");
  });
});

describe("backup streams the snapshot and removes it", () => {
  it("serves the bytes and cleans the temp dir", async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "nine-backup-test-"));
    process.env.TMPDIR = tmpRoot;
    let snapshotDir = "";
    try {
      let p = "";
      const sock = scriptedDaemon((m) => {
        if (m.text === "workspace") {
          return errReply("backup: no workspace is configured ([workspace].root); back up the store alone");
        }
        // The daemon writes snapshots via backup.NewTempDir(): a directory
        // directly under TMPDIR with the backup prefix.
        const dir = mkdtempSync(path.join(os.tmpdir(), "nine-backup-"));
        snapshotDir = dir;
        p = path.join(dir, "nine.db");
        writeFileSync(p, "SQLite format 3", { mode: 0o600 });
        return textReply("backup", { path: p, name: "nine-20261015-090000.db", bytes: 15 });
      });
      const base = await apiServerAt(sock);

      const w = await doReq(base, "GET", "/api/v1/backup");
      expect(w.status).toBe(200);
      expect(w.text).toBe("SQLite format 3");
      expect(w.headers["content-disposition"]).toContain(`filename="nine-20261015-090000.db"`);
      // The snapshot's directory does not outlive the download. The client can
      // see the last byte before the server's async cleanup settles, so give
      // it a beat (Go's recorder was synchronous).
      await new Promise((r) => setTimeout(r, 150));
      expect(existsSync(snapshotDir)).toBe(false);

      const ws = await doReq(base, "GET", "/api/v1/backup?with=workspace");
      expect(ws.status).toBe(400);
    } finally {
      process.env.TMPDIR = os.tmpdir();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
