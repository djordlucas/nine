import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { openAgentStores, type AgentStores } from "../memory/agent_stores.js";
import { newDispatcher } from "./dispatcher.js";
import { registerLoopTools, loopToolDefs } from "./register_loop.js";
import { adoptLoop, HostAbiVersion, sha256Of } from "../runtime/loop_blob.js";
import { setLoopCompiler } from "../toolchain/javy.js";
import "../memory/loop_blobs.js";
import "../memory/agents.js";
import "../memory/kv.js";
import "../memory/agent_stores.js";
import "../memory/loop_sources.js";

// The model-facing loop tools (adr/agent-db-consolidation.md §2): the loop is
// agent state the agent may rewrite, under the authoring rule — a declared
// capability the agent does not hold is refused, never granted — and a
// rewrite lands as probation, never an in-place edit of the running loop.
describe("loop tools", () => {
  let dir: string;
  let m: AgentStores;
  let agentID: string;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "nine-loop-tools-"));
    m = await openAgentStores(path.join(dir, "nine.db"), 0);
    const reg = m.registry();
    reg.agentCreateWithStatus("Watcher", "monitor", "[]", "", "", "", "active");
    agentID = reg.agentList()![0]!.id;
    setLoopCompiler(async (source: string) => ({
      bytes: new Uint8Array(Buffer.from(`wasm(${source.length})`)),
      toolchain: "javy test",
    }));
  });

  afterEach(() => {
    m.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function tools(held: string[] = []): Promise<(name: string, args: unknown) => Promise<string>> {
    const d = newDispatcher();
    const st = await m.agentStore(agentID);
    registerLoopTools(d, st, agentID, (_id: string, cap: string) => held.includes(cap));
    return (name: string, args: unknown) => (d.handlers[name] as (s: AbortSignal | undefined, a: unknown) => Promise<string>)(undefined, args);
  }

  it("loop_get describes the current loop and its source", async () => {
    const st = await m.agentStore(agentID);
    const src = "export const loop = { run: () => ({ result: 'done' }) };";
    const blob = new Uint8Array(Buffer.from("module-bytes"));
    st.loopSourcePut({ sha256: sha256Of(new TextEncoder().encode(src)), source: src, capabilities: "[]", toolchain: "javy test", created_at: "" });
    adoptLoop(st, {
      sha256: sha256Of(blob),
      size: blob.length,
      format: "wasip1",
      host_abi: HostAbiVersion,
      capabilities: "[]",
      source: "agent",
      author: agentID,
      origin_hash: sha256Of(new TextEncoder().encode(src)),
      toolchain: "javy test",
      blob,
    });
    const t = await tools();
    const out = JSON.parse(await t("loop_get", {})) as { sha256: string; status: string; source_text: string };
    expect(out.sha256).toBe(sha256Of(blob));
    expect(out.status).toBe("probation");
    expect(out.source_text).toBe(src);
  });

  it("loop_write compiles, records source, and enters probation", async () => {
    const t = await tools();
    const out = await t("loop_write", { source: "export const loop = {};" });
    expect(out).toContain("probation");
    const st = await m.agentStore(agentID);
    const cur = st.loopCurrentGet()!;
    expect(cur.status).toBe("probation");
    const [b, ok] = st.loopBlobGet(cur.sha256);
    expect(ok).toBe(true);
    expect(b.source).toBe("agent");
    expect(b.author).toBe(agentID);
    expect(b.toolchain).toBe("javy test");
    const [srcRow, okSrc] = st.loopSourceGet(b.origin_hash);
    expect(okSrc).toBe(true);
    expect(srcRow.source).toBe("export const loop = {};");
  });

  it("loop_write refuses a declaration the agent does not hold", async () => {
    const t = await tools(["workspace"]);
    await expect(t("loop_write", { source: "export const loop = {};", capabilities: ["workspace", "teleport"] })).rejects.toThrow(
      /does not hold/,
    );
    // Nothing was written: no probation, no blob.
    const st = await m.agentStore(agentID);
    expect(st.loopCurrentGet()).toBe(null);
  });

  it("loop_write passes a declaration the agent holds", async () => {
    const t = await tools(["workspace"]);
    const out = await t("loop_write", { source: "export const loop = {};", capabilities: ["workspace"] });
    expect(out).toContain("probation");
    const st = await m.agentStore(agentID);
    const [b, ok] = st.loopBlobGet(st.loopCurrentGet()!.sha256);
    expect(ok).toBe(true);
    expect(JSON.parse(b.capabilities)).toEqual(["workspace"]);
  });

  it("stays off without a store or grants wiring", () => {
    const d = newDispatcher();
    registerLoopTools(d, null, agentID, null);
    expect(d.handlers["loop_get"]).toBeUndefined();
    expect(d.handlers["loop_write"]).toBeUndefined();
    expect(loopToolDefs.map((t) => t.name).sort()).toEqual(["loop_get", "loop_write"]);
  });
});
