import { statSync, unlinkSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { removeTemp } from "../backup/backup.js";
import { SkillSourceUser, type Skill } from "../memory/skills.js";
import type { Goal } from "../memory/goals.js";
import { ConflictPrefix, TypeDone, TypeHistoryUser, TypeResponse, TurnOutcome, type Msg } from "../protocol/types.js";
import { dial, finalResp, operatorHarness, seqProvider } from "./harness.test.js";
import { providerFunc, type Request } from "../llm/provider.js";
import { ConfigGoalOrigin } from "./handlers_operator.js";
import "./index.js";

// Port of internal/runtime/operator_verbs_test.go.

describe("operator verbs", () => {
  it("goal create and delete over the wire", async () => {
    const [store, sock] = await operatorHarness(seqProvider([]));
    const c = await dial(sock);

    const res = await c.createGoal("watch the repo", "", "", "");
    expect(res.pursue_session).toBe("spawned");
    const g = res.goal as Goal;
    expect(g.id).not.toBe("");
    expect(g.description).toBe("watch the repo");
    expect(g.parent_type).toBe("operator");
    expect(g.status).toBe("active");

    // A sub-goal records its parent and gets no session of its own.
    const sub = await (await dial(sock)).createGoal("check the PRs", g.id, "", "");
    expect(sub.pursue_session).toBe("none");
    let threw = false;
    try {
      await (await dial(sock)).createGoal("orphan", "no-such-goal", "", "");
    } catch (err) {
      threw = (err as Error).message.includes("not found");
    }
    expect(threw).toBe(true);

    const del = await (await dial(sock)).deleteGoal(g.id);
    expect(del.deleted).toEqual([g.id, (sub.goal as Goal).id]);
    expect(del.session_stopped).toBe(true);
    expect((store.goalList() ?? []).length).toBe(0);
    expect((store.processesOfSession(g.id) ?? []).length).toBe(0);

    c.close();
  });

  // The operator chooses the role a goal's pursue session runs under; an
  // unknown role is refused, and the spawned process carries the role.
  it("goal create with a role", async () => {
    const [store, sock] = await operatorHarness(seqProvider([]));
    const res = await (await dial(sock)).createGoal("watch the repo", "", "", "pursue");
    expect(res.pursue_session).toBe("spawned");
    const g = res.goal as Goal;
    const [p, found] = store.processGet("goal:" + g.id);
    expect(found).toBe(true);
    expect(p.role).toBe("pursue");

    let threw = false;
    try {
      await (await dial(sock)).createGoal("bad role", "", "", "no-such-role");
    } catch (err) {
      threw = (err as Error).message.includes("unknown role");
    }
    expect(threw).toBe(true);
  });

  // The operator edits a goal over the wire: description, and the pursue
  // process's role and schedule. Unknown goal or role is refused.
  it("goal update over the wire", async () => {
    const [store, sock] = await operatorHarness(seqProvider([]));
    const res = await (await dial(sock)).createGoal("watch the repo", "", "", "");
    const g = res.goal as Goal;

    const upd = (await dial(sock)).updateGoal(g.id, "watch the repo daily", "24h", "monitor");
    const g2 = (await upd) as Goal;
    expect(g2.description).toBe("watch the repo daily");
    const [p, found] = store.processGet("goal:" + g.id);
    expect(found).toBe(true);
    expect(p.role).toBe("monitor");
    expect(p.schedule).toBe("");
    expect(p.interval_secs).toBe(86400);
    expect(store.goalGet(g.id)!.description).toBe("watch the repo daily");

    let threw = false;
    try {
      await (await dial(sock)).updateGoal("no-such-goal", "x", "", "");
    } catch (err) {
      threw = (err as Error).message.includes("not found");
    }
    expect(threw).toBe(true);

    threw = false;
    try {
      await (await dial(sock)).updateGoal(g.id, "", "", "no-such-role");
    } catch (err) {
      threw = (err as Error).message.includes("unknown role");
    }
    expect(threw).toBe(true);
  });

  // A goal nine.toml declares is re-seeded at every boot, so deleting it over
  // the wire would be undone silently. It is refused as a conflict instead.
  it("goal delete refuses a config goal", async () => {
    const [store, sock] = await operatorHarness(seqProvider([]));
    store.goalCreate("sec-watch", "watch", "", ConfigGoalOrigin);
    let err: Error | null = null;
    try {
      await (await dial(sock)).deleteGoal("sec-watch");
    } catch (e) {
      err = e as Error;
    }
    expect(err).not.toBeNull();
    expect(err!.message).toContain(ConflictPrefix);
    expect(store.goalGet("sec-watch")).not.toBeNull();
  });

  // The operator sets a goal's status over the wire; an unknown goal or status
  // is refused rather than written.
  it("goal set status over the wire", async () => {
    const [store, sock] = await operatorHarness(seqProvider([]));
    store.goalCreate("g1", "watch", "", "operator");
    const raw = (await (await dial(sock)).setGoalStatus("g1", "paused")) as Goal;
    expect(raw.id).toBe("g1");
    expect(raw.status).toBe("paused");
    expect(store.goalGet("g1")!.status).toBe("paused");

    for (const [name, id, status, want] of [
      ["unknown goal", "nope", "paused", "not found"],
      ["unknown status", "g1", "sleeping", "not one of"],
    ] as Array<[string, string, string, string]>) {
      let msg = "";
      try {
        await (await dial(sock)).setGoalStatus(id, status);
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg, name).toContain(want);
    }
    expect(store.goalGet("g1")!.status).toBe("paused");
  });

  it("list skills over the wire", async () => {
    const [store, sock] = await operatorHarness(seqProvider([]));
    store.skillUpsert({
      name: "triage",
      description: "sort issues",
      tags: ["ops"],
      content: "body",
      source: SkillSourceUser,
    } as Skill);

    const skills = await (await dial(sock)).listSkills();
    const s = skills.find((sk) => sk.name === "triage");
    expect(s, "triage missing").toBeDefined();
    expect(s!.source).toBe("user");
    expect(s!.description).toBe("sort issues");
    expect(s!.tags.length).toBe(1);
  });

  it("get skill over the wire", async () => {
    const [store, sock] = await operatorHarness(seqProvider([]));
    store.skillUpsert({
      name: "triage",
      description: "sort issues",
      tags: ["ops"],
      content: "# Triage\nbody",
      source: SkillSourceUser,
    } as Skill);

    const sk = await (await dial(sock)).getSkill("triage");
    expect(sk.name).toBe("triage");
    expect(sk.content).toBe("# Triage\nbody");
    expect(sk.source).toBe("user");
    expect(sk.tags.length).toBe(1);
    let msg = "";
    try {
      await (await dial(sock)).getSkill("nope");
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("not found");
  });

  // A backup is written to a temporary file the caller streams and removes:
  // the store alone as .db, or with the workspace as .tar.gz.
  it("backup over the wire", async () => {
    const [, sock] = await operatorHarness(seqProvider([]));
    const res = await (await dial(sock)).backup(false);
    expect(res.name.endsWith(".db")).toBe(true);
    expect(res.bytes > 0).toBe(true);
    expect(statSync(res.path).size).toBe(res.bytes);
    await removeTemp(res.path);
    let gone = false;
    try {
      statSync(res.path);
    } catch {
      gone = true;
    }
    expect(gone).toBe(true);
  });

  // History and the journal are read through the daemon, after a turn,
  // without attaching — a read must not register the caller as attached.
  it("session history and events over the wire", async () => {
    const [, sock] = await operatorHarness(seqProvider([finalResp("hello back")]));
    const c = await dial(sock);
    const id = await c.newConversation();
    await c.turn(id, "hello");

    // The journal is written asynchronously; wait for the turn to land.
    let history: Msg[] = [];
    const deadline = Date.now() + 5000;
    for (;;) {
      history = await (await dial(sock)).sessionHistory(id);
      if (history.length >= 2 || Date.now() > deadline) {
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(history.length >= 2).toBe(true);
    expect(history[0]!.type).toBe(TypeHistoryUser);
    expect(history[0]!.text).toBe("hello");
    expect(history[history.length - 1]!.type).toBe(TypeResponse);
    expect(history[history.length - 1]!.text).toBe("hello back");

    const events = await (await dial(sock)).sessionEvents(id, -1);
    expect(events.length > 0).toBe(true);
    expect(events[0]!.type).toBe("turn_start");
    expect(events[0]!.turn).toBe(1);
    const none = await (await dial(sock)).sessionEvents(id, 99);
    expect(none.length).toBe(0);

    for (const [name, fn] of [
      ["SessionHistory(unknown)", async () => (await dial(sock)).sessionHistory("no-such-session")],
      ["SessionEvents(unknown)", async () => (await dial(sock)).sessionEvents("no-such-session", 0)],
    ] as Array<[string, () => Promise<unknown>]>) {
      let msg = "";
      try {
        await fn();
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg, name).toContain("not found");
    }
  });

  // A watcher sees a turn another connection drives: its outcome and done.
  it("watch follows another connection's turn", async () => {
    const [, sock] = await operatorHarness(seqProvider([finalResp("watched reply")]));
    const c = await dial(sock);
    const id = await c.newConversation();

    const w = await dial(sock);
    await w.watch(id);
    let msg = "";
    try {
      await (await dial(sock)).watch("no-such-session");
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("not found");

    void c.turn(id, "hi").catch(() => {});

    const seen: Msg[] = [];
    for (;;) {
      const m = await w.nextEvent();
      seen.push(m);
      if (m.type === TypeDone) {
        break;
      }
    }
    expect(seen.length >= 2).toBe(true);
    const resp = seen[seen.length - 2]!;
    expect(resp.type).toBe(TypeResponse);
    expect(resp.text).toBe("watched reply");
    expect(seen[seen.length - 1]!.type).toBe(TypeDone);
  }, 20_000);

  // A turn submitted while another runs is queued, and says so; a turn that
  // runs and fails says that instead of looking like a refused request.
  it("submit turn reports queued and failed", async () => {
    let release!: () => void;
    const released = new Promise<void>((r) => {
      release = r;
    });
    let calls = 0;
    const provider = providerFunc(async (_signal: AbortSignal | undefined, _req: Request) => {
      calls++;
      if (calls === 1) {
        await released;
        throw new Error("model unreachable");
      }
      return finalResp("ok");
    });

    const [, sock] = await operatorHarness(provider);
    const c = await dial(sock);
    const id = await c.newConversation();

    const first = (async () => {
      const other = await dial(sock);
      return other.submitTurn(id, "first", false);
    })();

    // Wait until the first turn holds the worker, then submit a second.
    const deadline = Date.now() + 5000;
    while (calls === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const second = await dial(sock);
    const [outcome, detail, err] = await second.submitTurn(id, "second", false);
    expect(err).toBeNull();
    expect(outcome).toBe(TurnOutcome.Queued);
    expect(detail).toContain("queued");

    release();
    const [o, d] = await first;
    expect(o).toBe(TurnOutcome.Failed);
    expect(d).toContain("model unreachable");
    c.close();
    second.close();
  }, 20_000);
});
