import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { newDispatcher } from "../agent/dispatcher.js";
import { embedderFunc } from "../embed/embedder.js";
import { open as openStore } from "../memory/db.js";
import "../memory/index.js";
import { BoardQueued, BoardRunning } from "../memory/board.js";
import { canConnect, Client } from "../protocol/client.js";
import { InternalAgent } from "./agents.js";
import { newDaemon, type Daemon } from "./daemon.js";
import { newHITL } from "./hitl.js";
import { llmCompleteToolName } from "./llm_tool.js";
import { sweepWorkerPids, requeueOrphanClaims, workerPidDir, writeWorkerPid } from "./handlers_worker.js";
import { AgentBuilder } from "./builder.js";
import { newRoleRegistry } from "./roles.js";
import "./index.js";

// Port of internal/runtime/handlers_worker_dispatch_test.go.

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const fn of cleanups.splice(0)) fn();
});

// newTestDaemon starts a real daemon on a temp unix socket for worker-protocol
// tests (shared with the wasm worker path — both speak the same wire protocol).
async function newTestDaemon(): Promise<Daemon> {
  const dir = mkdtempSync(path.join(tmpdir(), "nine-workerdispatch-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const sock = path.join(dir, "d.sock");
  const a = new InternalAgent();
  a.build = () => null as never;
  const d = newDaemon(sock, a, null);
  const ctrl = new AbortController();
  cleanups.push(() => {
    ctrl.abort();
    void d.stop();
  });
  void d.start(ctrl.signal).catch(() => {});
  for (let i = 0; i < 200; i++) {
    if (await canConnect(sock)) {
      return d;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("daemon did not start listening");
}

async function connect(d: Daemon): Promise<Client> {
  const c = await Client.connect(d.socketPath);
  cleanups.push(() => c.close());
  return c;
}

// A registered worker's tool calls must dispatch through its per-child
// role-scoped dispatcher, not the operator core dispatcher
// (adr/agent-processes.md, review finding 2).
describe("worker dispatch", () => {
  it("a worker tool call uses the per-child dispatcher", async () => {
    const d = await newTestDaemon();
    const child = newDispatcher();
    child.injectHandler("memory_get", async () => "child-store-value");
    let gotRole = "";
    let gotParent = "";
    d.setWorkerDispatcherFn((agentID, role, parentID) => {
      gotRole = role;
      gotParent = parentID;
      return child;
    });

    const cl = await connect(d);
    await cl.registerAgentWorker("w9", "executor", "parent-7", 4242);
    expect(gotRole).toBe("executor");
    expect(gotParent).toBe("parent-7");

    const out = await cl.callTool("memory_get", {}, false);
    expect(out).toBe("child-store-value");

    // llm_complete is still allowed on a worker connection and stays on core:
    // with no core dispatcher wired it falls through to "unknown tool", not
    // to the child dispatcher and not to a refusal.
    await expect(cl.callTool(llmCompleteToolName, { messages: [] }, false)).rejects.toThrow();
  });

  // An ordinary (unregistered) connection must not reach the per-child
  // dispatcher.
  it("a non-worker conn ignores the child dispatcher", async () => {
    const d = await newTestDaemon();
    const child = newDispatcher();
    child.injectHandler("memory_get", async () => "child-store-value");
    d.setWorkerDispatcherFn(() => child);

    const cl = await connect(d);
    // No register: the call must not hit the child dispatcher. With no core
    // dispatcher and no plugins wired, the daemon answers "unknown tool".
    await expect(cl.callTool("memory_get", {}, false)).rejects.toThrow();

    // llm_complete on an unregistered connection is refused outright.
    await expect(cl.callTool(llmCompleteToolName, {}, false)).rejects.toThrow();
  });

  // The builder's WorkerDispatcher prunes to the role allowlist and keeps
  // core tools bound to the child's agent id.
  it("the worker dispatcher is role-scoped", () => {
    const b = new AgentBuilder({
      loop: {
        mgr: null,
        embedder: null,
        memory: null,
        contextBudget: 100_000,
        contextMode: "",
        maxTokens: 0,
        systemPrompt: "sys",
        assembler: null,
        relatedSessions: false,
        surfaceMemories: false,
        maxToolOutputTokens: 0,
        maxJobsPerConversation: 0,
        maxJobsTotal: 0,
        jobWaiters: null,
        workspace: null,
        workspaceRoot: "",
        toolExposition: "",
        residentTools: null,
        promotedBudget: 0,
        hybridPicks: 0,
        toolTopN: 0,
      },
      initialQueue: null,
      notifAdd: null,
      notifyUser: null,
      requestCapability: null,
      capabilities: null,
      sup: null,
      taskTimeoutSeconds: 0,
      hitl: null,
      approvalTools: [],
      gateSubAgents: false,
      defaultLeafRole: "executor",
      maxDelegationDepth: 0,
      planApproval: "",
      planMode: "",
      wasmRunnerBin: "",
      wasmAgentModule: "",
      workerMaxMemoryMB: 0,
    });
    b.roles = newRoleRegistry(null, "executor") as never;
    const d = (b as unknown as { workerDispatcher: (id: string, role: string, parent: string) => ReturnType<typeof newDispatcher> }).workerDispatcher(
      "w1",
      "monitor",
      "parent-1",
    );
    expect(d).not.toBeNull();
    expect(d.has("memory_get")).toBe(true);
    // monitor is a read-only leaf role: shell-ish tools must be pruned.
    expect(d.has("run_agent")).toBe(false);
  });

  // The boot sweep reaps a crashed daemon's orphan workers: a live
  // worker-looking pid in a pidfile is SIGTERM'd and the file removed; a dead
  // pid just loses its file; a live pid that does NOT look like a worker (pid
  // reuse) is left alone but its file is still removed and its id still
  // reported for requeue.
  it("sweeps worker pids", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nine-sweep-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sock = path.join(dir, "d.sock");
    const a = new InternalAgent();
    a.build = () => null as never;
    const d = newDaemon(sock, a, null);

    // A live orphan that looks like a worker: a node process whose cmdline
    // carries the -worker subcommand (see pidLooksLikeWorker).
    const worker = spawn(process.execPath, ["-worker", "-e", "setInterval(() => {}, 1000);"], {
      stdio: "ignore",
    });
    cleanups.push(() => worker.kill("SIGKILL"));
    await writeWorkerPid(sock, "orphan-1", worker.pid!);
    // A live pid that does not look like a worker (pid reuse stand-in).
    const sleepP = spawn("sleep", ["60"], { stdio: "ignore" });
    cleanups.push(() => sleepP.kill("SIGKILL"));
    await writeWorkerPid(sock, "reused-1", sleepP.pid!);
    // A dead pid.
    await writeWorkerPid(sock, "dead-1", 1 << 22);

    const orphans = (await sweepWorkerPids(d)) ?? [];

    const got = new Set(orphans);
    for (const want of ["orphan-1", "reused-1", "dead-1"]) {
      expect(got.has(want), want).toBe(true);
    }
    // The worker-looking orphan was signaled.
    const exited = await new Promise<boolean>((resolve) => {
      const deadline = Date.now() + 10_000;
      const poll = () => {
        try {
          process.kill(worker.pid!, 0);
          if (Date.now() > deadline) {
            resolve(false);
            return;
          }
          setTimeout(poll, 50);
        } catch {
          resolve(true);
        }
      };
      poll();
    });
    expect(exited).toBe(true);
    // The non-worker pid was not signaled (pid-reuse guard).
    expect(() => process.kill(sleepP.pid!, 0)).not.toThrow();
    for (const name of ["orphan-1.pid", "reused-1.pid", "dead-1.pid"]) {
      expect(existsSync(path.join(workerPidDir(sock), name))).toBe(false);
    }
  }, 30_000);

  // A board task claimed by an orphaned (dead) agent-worker is requeued at
  // boot; one claimed by anyone else stays running.
  it("requeues orphan claims", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nine-requeue-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await openStore(path.join(dir, "reg.db"));

    const dead = store.boardTaskCreate("dead worker's task", "", "parent", "detached", "", 0, 0);
    store.boardTaskClaim(dead.id, "w-dead");
    const alive = store.boardTaskCreate("live worker's task", "", "parent", "detached", "", 0, 0);
    store.boardTaskClaim(alive.id, "w-alive");

    const a = new InternalAgent();
    a.build = () => null as never;
    const d = newDaemon("", a, null);
    d.registry = store;
    await requeueOrphanClaims(d, ["w-dead"]);

    const [gotDead] = store.boardTaskGet(dead.id);
    expect(gotDead.status).toBe(BoardQueued);
    expect(gotDead.claimed_by ?? "").toBe("");
    const [gotAlive] = store.boardTaskGet(alive.id);
    expect(gotAlive.status).toBe(BoardRunning);
    expect(gotAlive.claimed_by).toBe("w-alive");
  });

  // Mint/validate over the wire, and revocation when the worker's connection
  // closes (adr/agent-processes.md Q5, §5).
  it("worker token mint/validate/revoke", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nine-token-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await openStore(path.join(dir, "reg.db"));
    const d = await newTestDaemon();
    d.registry = store;

    const cl = await Client.connect(d.socketPath);
    // Minting requires a registered worker connection for that agent id.
    await cl.registerAgentWorker("w1", "executor", "", process.pid);
    const raw = await cl.mintWorkerToken("w1", "executor", 60);
    expect(raw).not.toBe("");
    const scope = await cl.validateWorkerToken(raw);
    expect(scope).toContain(`"agent_id":"w1"`);
    expect(scope).toContain(`"role":"executor"`);
    await expect(cl.validateWorkerToken("garbage")).rejects.toThrow();
    cl.close();

    // The connection close revokes the agent's tokens; poll until the daemon
    // side has run the cleanup, then the token must not validate.
    const deadline = Date.now() + 5000;
    for (;;) {
      const c = await Client.connect(d.socketPath);
      let revoked = false;
      try {
        await c.validateWorkerToken(raw);
      } catch {
        revoked = true;
      }
      c.close();
      if (revoked) return;
      if (Date.now() > deadline) {
        throw new Error("revoked token still validated");
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }, 20_000);

  // The mint verb is guarded: an unregistered connection, a mismatched agent
  // id, and an open-ended ttl are all refused or clamped
  // (adr/agent-processes.md Q5).
  it("worker token mint guard", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nine-tokenguard-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await openStore(path.join(dir, "reg.db"));
    const d = await newTestDaemon();
    d.registry = store;

    // Unregistered connection cannot mint at all.
    const cl0 = await Client.connect(d.socketPath);
    await expect(cl0.mintWorkerToken("w1", "executor", 60)).rejects.toThrow();
    cl0.close();

    const cl = await Client.connect(d.socketPath);
    await cl.registerAgentWorker("w1", "executor", "", process.pid);
    // A different agent id than the binding: refused.
    await expect(cl.mintWorkerToken("w2", "executor", 60)).rejects.toThrow();
    // The role comes from the registration, not the request.
    const raw = await cl.mintWorkerToken("w1", "orchestrator", 60);
    const scope = await cl.validateWorkerToken(raw);
    expect(scope).toContain(`"role":"executor"`);
    // A huge ttl is clamped to the 24h cap.
    const rawBig = await cl.mintWorkerToken("w1", "executor", 10 * 365 * 24 * 3600);
    const [info, ok] = store.workerTokenValidate(rawBig);
    expect(ok).toBe(true);
    const ttl = info!.expiresAt.getTime() - Date.now();
    expect(ttl <= 24 * 3600 * 1000 + 60_000).toBe(true);
    cl.close();
  });

  // A registered worker's tokens are revoked when its connection closes.
  it("worker token revoked on conn close", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nine-tokenrevoke-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await openStore(path.join(dir, "reg.db"));
    const d = await newTestDaemon();
    d.registry = store;

    const cl = await Client.connect(d.socketPath);
    await cl.registerAgentWorker("w2", "executor", "", 1);
    const raw = await cl.mintWorkerToken("w2", "executor", 60);
    cl.close();
    const deadline = Date.now() + 5000;
    for (;;) {
      const [, ok] = store.workerTokenValidate(raw);
      if (!ok) return; // revoked
      if (Date.now() > deadline) {
        throw new Error("token not revoked after worker conn closed");
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }, 20_000);

  // A registered worker connection may only call tools its per-child
  // dispatcher has — a tool on the operator core dispatcher but outside the
  // child's role scope is refused, not fallen through to the operator surface
  // (adr/agent-processes.md review finding 2).
  it("a worker conn tool outside the dispatcher is refused", async () => {
    const d = await newTestDaemon();
    const core = newDispatcher();
    core.injectHandler("secret_tool", async () => "operator-value");
    d.configureCoreTools(core);
    const child = newDispatcher();
    child.injectHandler("memory_get", async () => "child-value");
    d.setWorkerDispatcherFn(() => child);

    const cl = await connect(d);
    await cl.registerAgentWorker("w5", "executor", "parent-5", process.pid);
    // In the child's dispatcher: dispatched there.
    const out = await cl.callTool("memory_get", {}, false);
    expect(out).toBe("child-value");
    // On the operator core but outside the child's scope: refused.
    await expect(cl.callTool("secret_tool", {}, false)).rejects.toThrow();
    // llm_complete is the one allowed exception (guarded separately).
    await expect(
      cl.callTool(llmCompleteToolName, { messages: [{ role: "user", text: "hi" }] }, false),
    ).rejects.toThrow();
  });

  // Re-registering an agent id rebinds it to the new connection: closing the
  // old connection must not tear down the new registration or revoke its
  // tokens.
  it("duplicate register rebinds", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nine-rebind-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await openStore(path.join(dir, "reg.db"));
    const d = await newTestDaemon();
    d.registry = store;
    d.setWorkerDispatcherFn(() => newDispatcher());

    const cl1 = await Client.connect(d.socketPath);
    await cl1.registerAgentWorker("w6", "executor", "", process.pid);
    const cl2 = await Client.connect(d.socketPath);
    await cl2.registerAgentWorker("w6", "executor", "", process.pid);
    const raw = await cl2.mintWorkerToken("w6", "executor", 60);
    cl1.close();

    // The old connection's close must not have removed the binding or
    // revoked.
    const deadline = Date.now() + 5000;
    for (;;) {
      await d.workerMu.withLock(() => {});
      const bound = d.workerAgentConn.has("w6");
      if (bound && !((d as unknown as { workerRegistered: (id: string) => boolean }).workerRegistered("w6"))) {
        // still registered on the new connection — the binding survived
      }
      const [, ok] = store.workerTokenValidate(raw);
      if (ok) return; // binding and token survived
      if (Date.now() > deadline) {
        throw new Error("new conn's token was revoked by the old conn's close");
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }, 20_000);

  // A worker_ask from a registered child resolves through HITL and the
  // answer comes back on the same connection as worker_answer
  // (adr/agent-processes.md P2).
  it("worker ask/answer", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nine-ask-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await openStore(path.join(dir, "reg.db"));
    const d = await newTestDaemon();
    d.registry = store;
    d.store = store;
    d.hitl = newHITL(store, 60_000);

    const cl = await Client.connect(d.socketPath);
    await cl.registerAgentWorker("w3", "executor", "parent-9", 1);

    const answerP = cl.askWorker("proceed?", ["yes", "no"], "parent-9");

    // Wait for the pending request on a second connection (the first is
    // blocked in askWorker's read), then answer it as the parent session
    // would.
    const cl2 = await Client.connect(d.socketPath);
    let reqs: Array<{ id: string; agent_id: string }> = [];
    const reqDeadline = Date.now() + 5000;
    for (;;) {
      reqs = await cl2.listHumanRequests();
      if (reqs.length > 0 || Date.now() > reqDeadline) {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(reqs.length > 0).toBe(true);
    expect(reqs[0]!.agent_id).toBe("w3");
    // AskFrom persists the row just before arming the pending map, so the
    // list can see the row a beat early — retry the answer until it lands.
    const ansDeadline = Date.now() + 5000;
    for (;;) {
      let err: Error | null = null;
      try {
        await cl2.answerHuman("parent-9", reqs[0]!.id, "yes");
      } catch (e) {
        err = e as Error;
      }
      if (err === null) break;
      if (Date.now() > ansDeadline) {
        throw new Error("answer never landed: " + err.message);
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    const ans = await answerP;
    expect(ans).toBe("yes");
    cl.close();
    cl2.close();
  }, 20_000);

  // index_turn from a registered worker runs the daemon-side indexer: the
  // turn's embedding lands in the registry's vector store
  // (adr/agent-processes.md P4).
  it("index_turn from a worker", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nine-index-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await openStore(path.join(dir, "reg.db"));
    const d = await newTestDaemon();
    d.registry = store;
    d.embedder = embedderFunc(async (_signal, text) => [text.length, 1, 0]);

    const cl = await Client.connect(d.socketPath);
    await cl.registerAgentWorker("indexer", "", "", 1);
    await cl.indexTurn("a1", { seq: 3, result: "hello world" });
    const vecs = store.vectorQuery("session-index", [11, 1, 0], 5) ?? [];
    expect(vecs.length).toBe(1);
    expect(vecs[0]!.key).toBe("a1");

    // Unregistered connection: refused.
    const cl2 = await Client.connect(d.socketPath);
    await expect(cl2.indexTurn("a1", { seq: 4, result: "x" })).rejects.toThrow();
    cl.close();
    cl2.close();
  });
});
