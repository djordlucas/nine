// The model-facing loop tools (adr/agent-db-consolidation.md §2): the loop is
// agent state the agent may modify freely — the way skills are — with one
// rule: a loop declaring capabilities the agent does not hold requires the
// operator's approval before it runs at all, and no loop grants itself. The
// authoring path is the same one the Builder uses: record the source, compile
// with the daemon-side Javy toolchain (never an agent-run compiler), adopt
// into probation.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { Store } from "../memory/db.js";
import { adoptLoop, HostAbiVersion } from "../runtime/loop_blob.js";
import { loopCompiler } from "../toolchain/javy.js";
import { createHash } from "node:crypto";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs } from "./workspace.js";

export const loopToolDefs: llm.ToolDef[] = [
  {
    name: "loop_get",
    displayName: "Read My Loop",
    description:
      "Read your own loop runtime: its content address, provenance, declared capabilities, host ABI, adoption state, and — when it was authored from source — its JavaScript source. Your loop is your state: you may rewrite it with loop_write.",
    input_schema: schema(`{"type":"object","properties":{}}`),
  },
  {
    name: "loop_write",
    displayName: "Rewrite My Loop",
    description:
      "Rewrite your own loop from JavaScript source (against the host-interface SDK — loop_get shows the current source as the starting point). The daemon's Javy toolchain compiles it and the new loop runs under probation first: a failing first run rolls you back to the previous loop. The capabilities you declare are declarations, never grants: a declaration exceeding what you hold is refused — ask the operator instead.",
    input_schema: schema(
      `{"type":"object","required":["source"],"properties":{"source":{"type":"string","description":"The loop's JavaScript source."},"capabilities":{"type":"array","items":{"type":"string"},"description":"The capabilities the loop declares."}}}`,
    ),
  },
];

// grantsFor is the §2 authoring rule's other half: whether the agent holds a
// capability. Held grants are the operator's (§7a) — registry state the wiring
// resolves, so this tool never reads the registry itself.
export type LoopGrants = (agentID: string, capability: string) => boolean;

/**
 * RegisterLoopTools registers loop_get and loop_write into d, backed by the
 * agent's own store. A null store (or null grants) leaves the tools off: the
 * single-store layout has no per-agent loop to read or write.
 */
export function registerLoopTools(
  d: Dispatcher,
  store: Store | null,
  agentID: string,
  grants: LoopGrants | null,
): void {
  if (store === null || grants === null) {
    return;
  }
  const st = store;

  d.handlers["loop_get"] = async (_signal: AbortSignal | undefined, args: unknown): Promise<string> => {
    void decodeArgs(args);
    const cur = st.loopCurrentGet();
    if (cur === null) {
      return "this agent holds no loop; the daemon's bundled runtime applies";
    }
    const [b, ok] = st.loopBlobGet(cur.sha256);
    if (!ok) {
      throw new Error(`the current loop ${cur.sha256} is not in the store`);
    }
    let source = "";
    if (b.origin_hash !== "") {
      const [src, okSrc] = st.loopSourceGet(b.origin_hash);
      if (okSrc) {
        source = src.source;
      }
    }
    const caps = (() => {
      try {
        return JSON.parse(b.capabilities || "[]") as string[];
      } catch {
        return [];
      }
    })();
    return JSON.stringify({
      sha256: b.sha256,
      size: b.size,
      format: b.format,
      host_abi: b.host_abi,
      capabilities: caps,
      source: b.source,
      toolchain: b.toolchain,
      status: cur.status,
      rollback_to: cur.rollback_to,
      source_text: source,
    });
  };

  d.handlers["loop_write"] = async (_signal: AbortSignal | undefined, args: unknown): Promise<string> => {
    const a = decodeArgs<{ source?: string; capabilities?: unknown }>(args);
    const source = a?.source ?? "";
    if (source === "") {
      throw new Error("loop_write requires source");
    }
    const caps = a !== null && Array.isArray(a.capabilities) ? a.capabilities.filter((c) => typeof c === "string") : [];
    // The §2 authoring rule: a declaration the agent does not hold is refused
    // — never grant yourself. The operator's adoption path is the approval.
    for (const c of caps) {
      if (!grants(agentID, c)) {
        throw new Error(
          `the loop declares ${JSON.stringify(c)}, which this agent does not hold; the operator must adopt a loop that exceeds held capabilities — capability_request is the path`,
        );
      }
    }
    const sourceHash = createHash("sha256").update(source).digest("hex");
    let compiled: { bytes: Uint8Array; toolchain: string };
    compiled = await loopCompiler(source);
    const sha = createHash("sha256").update(compiled.bytes).digest("hex");
    st.loopSourcePut({
      sha256: sourceHash,
      source,
      capabilities: JSON.stringify(caps),
      toolchain: compiled.toolchain,
      created_at: "",
    });
    adoptLoop(st, {
      sha256: sha,
      size: compiled.bytes.length,
      format: "wasip1",
      host_abi: HostAbiVersion,
      capabilities: JSON.stringify(caps),
      source: "agent",
      author: agentID,
      origin_hash: sourceHash,
      toolchain: compiled.toolchain,
      blob: compiled.bytes,
    });
    st.journalState(agentID, "loop_authored", { sha256: sha, source_sha256: sourceHash, toolchain: compiled.toolchain, author: "agent" });
    return `authored loop ${sha} (${compiled.toolchain}); it runs under probation first — a failing first run rolls back to the previous loop`;
  };
}
