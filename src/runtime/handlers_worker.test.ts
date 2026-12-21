import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";

import { InternalAgent } from "./agents.js";
import { MsgEncoder, newDaemon, type Daemon } from "./daemon.js";
import type { EventSink } from "./eventsink.js";
import type { SessionEvent } from "../memory/events.js";
import { newSupervisor, EventAgentCompletes, EventGapReported } from "./supervisor.js";
import {
  handleAgentWorkerRegister,
  handleSupervisorEvent,
  handleWorkerEvent,
  handleWorkerResult,
  registerWorkerWait,
  toolAllowedOnConn,
  workerAgentID,
} from "./handlers_worker.js";
import type { Socket } from "node:net";
import * as protocol from "../protocol/index.js";
import "./index.js";

// Port of internal/runtime/handlers_worker_test.go, plus the worker-facing
// llm_tool_test.go guard, over a fake connection stand-in: a PassThrough
// drains the encoder's writes the way the Go test's io.Copy(io.Discard)
// drains its net.Pipe client end.

// fakeSink records journaled worker events.
class fakeSink implements EventSink {
  events: SessionEvent[] = [];
  append(ev: SessionEvent): void {
    this.events.push(ev);
  }
  async close(): Promise<void> {}
}

type workerHarness = [Daemon, fakeSink, Socket, MsgEncoder];

function workerTestDaemon(): workerHarness {
  const sink = new fakeSink();
  const a = new InternalAgent();
  a.build = () => null as never;
  const d = newDaemon("", a, null);
  d.sink = sink;
  const conn = new PassThrough() as unknown as Socket;
  conn.on("error", () => {}); // a PassThrough never errors here; keep the drain silent
  const enc = new MsgEncoder(conn);
  return [d, sink, conn, enc];
}

describe("agent worker handlers", () => {
  it("register binds the connection", async () => {
    const [d, , conn, enc] = workerTestDaemon();
    await handleAgentWorkerRegister(d, conn, enc, { agentID: "w1", role: "executor", pid: 4242 } as never);
    expect(workerAgentID(d, conn)).toBe("w1");
    expect(d.workerRoles.get("w1")).toBe("executor");
  });

  // The child claims another agent's id in the payload; the binding must win.
  it("forces the event's agent id from the binding", async () => {
    const [d, sink, conn, enc] = workerTestDaemon();
    await handleAgentWorkerRegister(d, conn, enc, { agentID: "w1", role: "executor", pid: 1 } as never);

    const ev = protocol.newToolStartMsg("someone-else", "shell", "Shell", "core", undefined);
    handleWorkerEvent(d, conn, enc, { event: protocol.newWorkerEventMsg(ev) } as never);

    expect(sink.events.length).toBe(1);
    expect(sink.events[0]!.agent_id).toBe("w1");
  });

  it("refuses events before register", () => {
    const [d, sink, conn, enc] = workerTestDaemon();
    const ev = protocol.newToolStartMsg("w1", "shell", "Shell", "core", undefined);
    handleWorkerEvent(d, conn, enc, { event: protocol.newWorkerEventMsg(ev) } as never);
    expect(sink.events.length).toBe(0);
  });

  // The payload claims another agent's id; delivery is keyed by the binding.
  it("delivers a result to the registered waiter", async () => {
    const [d, , conn, enc] = workerTestDaemon();
    await handleAgentWorkerRegister(d, conn, enc, { agentID: "w1", role: "executor", pid: 1 } as never);
    const wait = registerWorkerWait(d, "w1");
    handleWorkerResult(d, conn, enc, { agentID: "forged", taskID: "task_1", result: "42", status: "done" } as never);
    const got = await Promise.race([
      wait.recv().then((r) => r.value),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000)),
    ]);
    expect(got).not.toBeNull();
    expect((got as { taskID: string }).taskID).toBe("task_1");
    expect((got as { result: string }).result).toBe("42");
    expect((got as { status: string }).status).toBe("done");
  });

  // A supervisor_event forwarded by a P4 supervisor-worker child runs the
  // daemon-side reaction, with the journal seq carried as the dedup key
  // (R-SUP.6).
  it("runs the supervisor reaction from the verb", async () => {
    const [d, , , enc] = workerTestDaemon();

    const notes: string[] = [];
    const sup = newSupervisor(0);
    sup.setReactions({
      notify: (dedupKey: string, agentID: string, text: string) => notes.push(`${dedupKey}|${agentID}|${text}`),
    });
    d.configureSupervisor(sup);

    await handleSupervisorEvent(d, enc, {
      seq: 42,
      agentID: "conv-1",
      kind: EventGapReported,
      payload: "no http fetch tool",
    } as never);
    expect(notes.length).toBe(1);
    expect(notes[0]).toContain("supervisor-42");
    expect(notes[0]).toContain("no http fetch tool");

    // No supervisor wired: the verb errors instead of panicking.
    const [d2, , , enc2] = workerTestDaemon();
    await handleSupervisorEvent(d2, enc2, { seq: 1, agentID: "a", kind: EventAgentCompletes, payload: "" } as never);
  });
});

describe("llm_complete guard", () => {
  // llm_complete is guarded by worker registration: refused on an ordinary
  // connection, allowed on a registered worker's; other tools are unaffected.
  it("is allowed only on a registered worker connection", async () => {
    const [d, , conn, enc] = workerTestDaemon();
    const unreg = new PassThrough() as unknown as Socket;
    unreg.on("error", () => {});
    const unregEnc = new MsgEncoder(unreg);

    expect(toolAllowedOnConn(d, unreg, "llm_complete", "")).toBe(false);

    await handleAgentWorkerRegister(d, conn, enc, { agentID: "w1", role: "executor", pid: 1 } as never);
    expect(toolAllowedOnConn(d, conn, "llm_complete", "")).toBe(true);
    // Other tools are unaffected by the guard.
    expect(toolAllowedOnConn(d, unreg, "memory_get", "")).toBe(true);
    void unregEnc;
  });
});
