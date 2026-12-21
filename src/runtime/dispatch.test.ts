import net from "node:net";
import { describe, expect, it } from "vitest";

import { ClientMsgTypes, type Msg } from "../protocol/types.js";
import { decodeRequest } from "../protocol/request.js";
import { TypeError } from "../protocol/types.js";
import { finalResp, makeFactory, seqProvider, startDaemon } from "./harness.test.js";

// Port of internal/runtime/dispatch_test.go.

// sendOne dials the daemon, sends one message and reads one reply line.
function sendOne(sock: string, m: Msg): Promise<Msg | null> {
  return new Promise((resolve, reject) => {
    const conn = net.connect(sock);
    let buf = "";
    const fail = (err: Error) => {
      conn.destroy();
      reject(err);
    };
    conn.on("error", fail);
    conn.on("connect", () => {
      conn.write(JSON.stringify(m) + "\n");
    });
    conn.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const i = buf.indexOf("\n");
      if (i === -1) return;
      conn.destroy();
      try {
        resolve(JSON.parse(buf.slice(0, i)) as Msg);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    // Some handlers close the connection without replying; that still means
    // the message was routed.
    conn.on("close", () => resolve(null));
  });
}

// Every type in protocol.ClientMsgTypes must be routed by the daemon's dispatch
// switch. The assertion is deliberately weak on semantics: a reply of "no such
// conversation" or a validation error is a pass, because it proves the message
// reached a handler. Only the default branch is a failure.
describe("dispatch", () => {
  it("routes every client message type", async () => {
    const [, sock] = await startDaemon(makeFactory(seqProvider([finalResp("ok")])), null, null);

    for (const mt of ClientMsgTypes) {
      // AgentID and Text are filled with placeholders so a handler that
      // requires them fails on its own terms rather than on a nil field.
      const reply = await sendOne(sock, { type: mt, agent_id: "no-such-agent", text: "probe" } as Msg);
      if (reply === null) continue;
      if (reply.type === TypeError && (reply.text ?? "").includes("unknown message type")) {
        throw new Error(
          `${mt} reached the dispatch switch's default branch: ${reply.text}\n` +
            "declare a case for it, or drop it from protocol.ClientMsgTypes",
        );
      }
    }
  }, 30_000);

  // Every query kind answers something: the field-less verbs decode to one
  // QueryReq and are routed by a second, inner switch on Kind, so a verb
  // missing a case there produces nothing — the outer test would read that as
  // "routed" and skip, while a client calling the verb blocks until its own
  // deadline.
  it("answers every query kind", async () => {
    const [, sock] = await startDaemon(makeFactory(seqProvider([finalResp("ok")])), null, null);

    for (const mt of ClientMsgTypes) {
      let r: ReturnType<typeof decodeRequest>;
      try {
        r = decodeRequest({ type: mt, agent_id: "no-such-agent", text: "probe", request_id: "probe" } as Msg);
      } catch {
        continue;
      }
      if (!("kind" in r)) continue;
      const reply = await sendOne(sock, { type: mt } as Msg);
      if (reply === null) {
        throw new Error(
          `${mt} produced no reply — it has no case in the QueryReq switch in dispatch, so a client calling it blocks until its own deadline`,
        );
      }
    }
  }, 30_000);
});
