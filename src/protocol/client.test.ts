import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  newAgentErrorMsg,
  newConversationIDMsg,
  newDoneMsg,
  newErrorMsg,
  newNoticeMsg,
  newResponseChunkMsg,
  newResponseMsg,
  newTextMsg,
  newToolEndMsg,
  newToolStartMsg,
} from "./messages.js";
import { Client } from "./client.js";
import { Msg, StatusQueued, StatusTurnFailed, TypeDone, TypeError, TypeNotice, TypeNewConversation, TypeResponse, TypeResponseChunk, TypeToolEnd, TypeToolStart, TypeUserTurn } from "./types.js";
import { TurnOutcome } from "./types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

// fakeDaemon is a scriptable server on a Unix socket, exercising the client's
// defensive branches a healthy daemon never produces.
class fakeDaemon {
  received: Msg[] = [];
  private readonly srv: net.Server;
  readonly sock: string;

  constructor(private readonly handle: (write: (m: Msg) => void, in_: Msg) => void) {
    const dir = tempDir("nine-fake");
    this.sock = path.join(dir, "d.sock");
    this.srv = net.createServer((conn) => {
      let buf = "";
      conn.on("data", (data: Buffer) => {
        buf += data.toString("utf8");
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (line === "") continue;
          const in_ = JSON.parse(line) as Msg;
          this.received.push(in_);
          const write = (m: Msg): void => {
            conn.write(JSON.stringify(m) + "\n");
          };
          this.handle(write, in_);
        }
      });
    });
    this.srv.listen(this.sock);
  }

  async connect(): Promise<Client> {
    const c = await Client.connect(this.sock);
    return c;
  }

  lastReceived(): Msg {
    const last = this.received[this.received.length - 1];
    expect(last).toBeDefined();
    return last!;
  }

  close(): void {
    this.srv.close();
  }
}

// rawServer writes bytes the Msg encoder would never produce.
function rawServer(handle: (conn: net.Socket) => void): string {
  const dir = tempDir("nine-raw");
  const sock = path.join(dir, "d.sock");
  const srv = net.createServer((conn) => handle(conn));
  srv.listen(sock);
  return sock;
}

describe("Client defensive branches", () => {
  it("surfaces daemon error replies", async () => {
    const f = new fakeDaemon((write, in_) => write(newErrorMsg("boom: " + in_.type)));
    try {
      const calls: Array<[string, (c: Client) => Promise<unknown>]> = [
        ["NewConversation", (c) => c.newConversation()],
        ["Attach", (c) => c.attach("a1")],
        ["Turn", (c) => c.turn("a1", "hi")],
        ["Status", (c) => c.status()],
        ["Context", (c) => c.context("a1")],
        ["ListGoals", (c) => c.listGoals()],
        ["ListWorkflows", (c) => c.listWorkflows()],
        ["ListTools", (c) => c.listTools()],
        ["ListPlugins", (c) => c.listPlugins()],
        ["ListSandboxedTools", (c) => c.listSandboxedTools()],
        ["StopWorkflow", (c) => c.stopWorkflow("w1")],
        ["FailWorkflow", (c) => c.failWorkflow("w1", false)],
        ["StopSession", (c) => c.stopSession("a1", false)],
        ["AnswerHuman", (c) => c.answerHuman("a1", "r1", "yes")],
        ["SetPlanMode", (c) => c.setPlanMode("a1", "plan-only")],
        ["PluginCall", (c) => c.pluginCall("t", undefined)],
      ];
      for (const [name, call] of calls) {
        const c = await f.connect();
        const err = await call(c).then(
          () => null,
          (e: unknown) => e as Error,
        );
        expect(err, name).not.toBeNull();
        expect(err!.message, name).toContain("boom");
        c.close();
      }
    } finally {
      f.close();
    }
  });

  it("rejects a reply of the wrong type", async () => {
    const f = new fakeDaemon((write) => write(newDoneMsg("a1")));
    try {
      const calls: Array<[string, (c: Client) => Promise<unknown>]> = [
        ["NewConversation", (c) => c.newConversation()],
        ["Attach", (c) => c.attach("a1")],
        ["Status", (c) => c.status()],
        ["Context", (c) => c.context("a1")],
        ["ListGoals", (c) => c.listGoals()],
        ["ListWorkflows", (c) => c.listWorkflows()],
        ["ListNotifications", (c) => c.listNotifications(false)],
        ["ListTools", (c) => c.listTools()],
        ["ListPlugins", (c) => c.listPlugins()],
        ["ReloadPlugins", (c) => c.reloadPlugins()],
        ["ListSandboxedTools", (c) => c.listSandboxedTools()],
        ["ReloadSandboxedTools", (c) => c.reloadSandboxedTools()],
        ["StopWorkflow", (c) => c.stopWorkflow("w1")],
        ["FailWorkflow", (c) => c.failWorkflow("w1", false)],
        ["StopSession", (c) => c.stopSession("a1", false)],
        ["AnswerHuman", (c) => c.answerHuman("a1", "r1", "yes")],
        ["SetPlanMode", (c) => c.setPlanMode("a1", "plan-only")],
        ["PluginCall", (c) => c.pluginCall("t", undefined)],
      ];
      for (const [name, call] of calls) {
        const c = await f.connect();
        const err = await call(c).then(
          () => null,
          (e: unknown) => e as Error,
        );
        expect(err, name).not.toBeNull();
        expect(err!.message, name).toContain("unexpected reply");
        c.close();
      }
    } finally {
      f.close();
    }
  });

  it("streams progress before returning the response", async () => {
    const f = new fakeDaemon((write, in_) => {
      if (in_.type !== TypeUserTurn) return;
      write(newToolStartMsg("a1", "echo", "Echo", "", undefined));
      write(newResponseChunkMsg("a1", "par"));
      write(newResponseChunkMsg("a1", "tial"));
      write(newToolEndMsg("a1", "echo", "Echo", "", undefined, "out"));
      write(newResponseMsg("a1", "final answer"));
      write(newDoneMsg("a1"));
    });
    try {
      const got: string[] = [];
      const chunks: string[] = [];
      const c = await f.connect();
      const answer = await c.turnWithProgress("a1", "hi", (e) => {
        got.push(e.type);
        if (e.type === TypeResponseChunk) chunks.push(e.text ?? "");
      });
      expect(answer).toBe("final answer");
      const want = [TypeToolStart, TypeResponseChunk, TypeResponseChunk, TypeToolEnd];
      expect(got).toEqual(want);
      expect(chunks.join("")).toBe("partial");
      // The final response is not delivered as a progress event.
      expect(got).not.toContain(TypeResponse);
      c.close();
    } finally {
      f.close();
    }
  });

  it("stops a turn on a mid-stream error", async () => {
    const f = new fakeDaemon((write, in_) => {
      if (in_.type !== TypeUserTurn) return;
      write(newResponseChunkMsg("a1", "start"));
      write(newErrorMsg("turn exploded"));
    });
    try {
      const c = await f.connect();
      await expect(c.turnWithProgress("a1", "hi", null)).rejects.toThrow(/turn exploded/);
      c.close();
    } finally {
      f.close();
    }
  });

  it("allows a null progress callback", async () => {
    const f = new fakeDaemon((write, in_) => {
      if (in_.type !== TypeUserTurn) return;
      write(newResponseChunkMsg("a1", "x"));
      write(newResponseMsg("a1", "done"));
      write(newDoneMsg("a1"));
    });
    try {
      const c = await f.connect();
      expect(await c.turn("a1", "hi")).toBe("done");
      c.close();
    } finally {
      f.close();
    }
  });

  it("fails when the connection closes mid-stream", async () => {
    const sock = rawServer((conn) => {
      conn.once("data", () => {
        conn.write(JSON.stringify(newResponseChunkMsg("a1", "partial")) + "\n");
        conn.end();
      });
    });
    const c = await Client.connect(sock);
    await expect(c.turn("a1", "hi")).rejects.toThrow();
    c.close();
  });

  it("rejects a malformed reply", async () => {
    const sock = rawServer((conn) => {
      conn.once("data", () => {
        conn.write("{not json at all\n");
        conn.end();
      });
    });
    const c = await Client.connect(sock);
    await expect(c.newConversation()).rejects.toThrow();
    c.close();
  });

  it("fails to connect when nothing is listening", async () => {
    await expect(Client.connect("/tmp/nine-definitely-not-listening.sock")).rejects.toThrow();
  });
});

describe("Client request encoding", () => {
  it("user_turn carries agent and text", async () => {
    const f = new fakeDaemon((write, in_) => {
      if (in_.type === TypeNewConversation) write(newConversationIDMsg("c1"));
      else if (in_.type === TypeUserTurn) {
        write(newResponseMsg("a1", "ok"));
        write(newDoneMsg("a1"));
      } else write(newTextMsg(in_.type, "{}"));
    });
    try {
      const c = await f.connect();
      await c.turn("agent-7", "hello there");
      const got = f.lastReceived();
      expect(got.type).toBe(TypeUserTurn);
      expect(got.agent_id).toBe("agent-7");
      expect(got.text).toBe("hello there");
      c.close();
    } finally {
      f.close();
    }
  });

  it("carries the interactive flag to the wire", async () => {
    const f = new fakeDaemon((write, in_) => {
      if (in_.type === TypeNewConversation) write(newConversationIDMsg("c1"));
      else write(newTextMsg(in_.type, "{}"));
    });
    try {
      const c = await f.connect();
      await c.newConversationInteractive(true);
      expect(f.lastReceived().interactive).toBe(true);
      c.close();
    } finally {
      f.close();
    }
  });

  it("session_stop --all uses the sentinel text", async () => {
    const f = new fakeDaemon((write, in_) => {
      if (in_.type === TypeNewConversation) write(newConversationIDMsg("c1"));
      else write(newTextMsg(in_.type, "{}"));
    });
    try {
      const c = await f.connect();
      await c.stopSession("", true);
      const got = f.lastReceived();
      expect(got.type).toBe("session_stop");
      expect(got.text).toBe("--all");
      c.close();
    } finally {
      f.close();
    }
  });

  it("reads a reply past 64 KiB", async () => {
    const big = "x".repeat(512 * 1024);
    const f = new fakeDaemon((write, in_) => {
      write(newTextMsg(in_.type, `[{"type":"response","text":"${big}"}]`));
    });
    try {
      const c = await f.connect();
      const history = await c.sessionHistory("a1");
      expect(history).toHaveLength(1);
      expect(history[0]?.text).toHaveLength(big.length);
      c.close();
    } finally {
      f.close();
    }
  });

  it("submitTurn tells queued, failed, refused and completed apart", async () => {
    const f = new fakeDaemon((write, in_) => {
      switch (in_.text) {
        case "busy": {
          const n = newNoticeMsg("a1", "queued for later");
          n.status = StatusQueued;
          write(n);
          break;
        }
        case "fails":
          write(newNoticeMsg("a1", "planning pass instead"));
          {
            const e = newAgentErrorMsg("a1", "model unreachable");
            e.status = StatusTurnFailed;
            write(e);
          }
          break;
        case "refused":
          write(newAgentErrorMsg("a1", "conversation a1 not found"));
          break;
        default:
          write(newToolStartMsg("a1", "t", "", "", undefined));
          write(newNoticeMsg("a1", "a mid-turn notice"));
          write(newResponseMsg("a1", "the reply"));
          write(newDoneMsg("a1"));
      }
    });
    try {
      const cases: Array<[string, TurnOutcome, string, boolean]> = [
        ["busy", TurnOutcome.Queued, "queued for later", false],
        ["fails", TurnOutcome.Failed, "model unreachable", false],
        ["refused", 0 as TurnOutcome, "", true],
        ["hello", TurnOutcome.Completed, "the reply", false],
      ];
      for (const [text, wantOutcome, wantDetail, wantErr] of cases) {
        const c = await f.connect();
        const [outcome, detail, err] = await c.submitTurn("a1", text, false);
        if (wantErr) {
          expect(err, text).not.toBeNull();
        } else {
          expect(err, text).toBeNull();
          expect(outcome, text).toBe(wantOutcome);
          expect(detail, text).toBe(wantDetail);
        }
        c.close();
      }
    } finally {
      f.close();
    }
  });
});
