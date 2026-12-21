import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { Socket } from "node:net";

import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import type { ToolMeta } from "../memory/wasm_tools.js";
import { TypeError, TypeWasmTools, type Msg } from "../protocol/types.js";
import { InternalAgent } from "./agents.js";
import { MsgEncoder, newDaemon, type Daemon } from "./daemon.js";
import { handleWasmTools } from "./handlers_wasmtools.js";
import "./index.js";

// Port of internal/runtime/handlers_wasmtools_test.go.

// handleWasmToolsReply runs one wasm_tools op against a daemon backed by a
// test store and returns the decoded reply text (or the error text).
async function handleWasmToolsReply(d: Daemon, r: { op: string; hash?: string; input?: string }): Promise<[string, boolean]> {
  const conn = new PassThrough() as unknown as Socket;
  conn.on("error", () => {});
  const chunks: string[] = [];
  conn.on("data", (c: Buffer) => chunks.push(c.toString()));
  const enc = new MsgEncoder(conn);
  await handleWasmTools(d, undefined, enc, r as never);
  const msg = JSON.parse(chunks.join("").split("\n")[0]!) as Msg;
  if (msg.type === TypeError) {
    return [msg.text ?? "", false];
  }
  if (msg.type !== TypeWasmTools) {
    throw new Error(`reply type = ${JSON.stringify(msg.type)}`);
  }
  return [msg.text ?? "", true];
}

async function wasmDaemon(): Promise<[Daemon, Store]> {
  const st = await openTestStore();
  const a = new InternalAgent();
  a.build = () => null as never;
  const d = newDaemon("", a, null);
  d.configureMemory(st);
  return [d, st];
}

describe("handleWasmTools", () => {
  it("covers list, get, source and revoke", async () => {
    const [d, st] = await wasmDaemon();

    // Empty list first.
    const [list1, ok1] = await handleWasmToolsReply(d, { op: "list" });
    expect(ok1, list1).toBe(true);
    const parsed1 = JSON.parse(list1) as { tools: ToolMeta[] };
    expect(parsed1.tools ?? []).toHaveLength(0);

    const hash = st.toolPush("session-1", "package main", new TextEncoder().encode("module-bytes"), "wasip1");

    const [list2, ok2] = await handleWasmToolsReply(d, { op: "list" });
    expect(ok2, list2).toBe(true);
    const parsed2 = JSON.parse(list2) as { tools: ToolMeta[] };
    expect(parsed2.tools.length).toBe(1);
    expect(parsed2.tools[0]!.hash).toBe(hash);

    const [get, okGet] = await handleWasmToolsReply(d, { op: "get", hash });
    expect(okGet, get).toBe(true);
    const meta = JSON.parse(get) as ToolMeta;
    expect(meta.hash).toBe(hash);
    expect(meta.author).toBe("session-1");
    expect(meta.size).toBe("module-bytes".length);

    const [source, okSource] = await handleWasmToolsReply(d, { op: "source", hash });
    expect(okSource, source).toBe(true);
    expect(source).toContain("package main");

    // Unknown hash is an error.
    const [, okUnknown] = await handleWasmToolsReply(d, { op: "get", hash: "deadbeef" });
    expect(okUnknown).toBe(false);

    // Revoke tombstones and journals.
    const [revoke, okRevoke] = await handleWasmToolsReply(d, { op: "revoke", hash });
    expect(okRevoke, revoke).toBe(true);
    expect(revoke).toContain(`"revoked":true`);
    const [metaAfter] = st.toolMetaGet(hash);
    expect(metaAfter.revoked).toBe(true);
    const evs = st.sessionEventsByAgent("operator") ?? [];
    expect(evs.length).toBe(1);
    expect(evs[0]!.type).toBe("tool_revoke");

    // Unknown op is an error.
    const [, okExplode] = await handleWasmToolsReply(d, { op: "explode" });
    expect(okExplode).toBe(false);
  });

  it("refuses a run without a core dispatcher", async () => {
    const [d, st] = await wasmDaemon();
    const hash = st.toolPush("s", "src", new TextEncoder().encode("m"), "wasip1");
    const [text, ok] = await handleWasmToolsReply(d, { op: "run", hash, input: "{}" });
    expect(ok).toBe(false);
    expect(text).toContain("no core dispatcher");
  });
});
