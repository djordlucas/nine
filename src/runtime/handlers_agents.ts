// Ported from internal/runtime/handlers_agents.go.
//
// Stored agent definitions over the wire (adr/agents-concept.md A5):
// the agent_* verbs compose, read, change and remove an agent definition in the
// daemon's store, and agent_run starts a conversation from one. The agent's
// database is the agent (adr/agent-db-consolidation.md §1): agent_export
// snapshots it into the bundle, agent_import loads it staged and hash-verified
// (§8), and agent_approve adopts it (§7a).
//
// Go methods on *Daemon are ported as exported functions taking the daemon as
// their first argument — the shape daemon.ts's dispatch calls them in:
// handleAgentList(d, enc), await handleAgentRun(d, enc, id, interactive), etc.

import { Buffer } from "node:buffer";
import { mkdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { agentBundleTarWithDB, parseAgentBundleTarWithDB, type AgentManifest } from "../memory/agent_bundle.js";
import { AgentStaged, type Agent, type AgentPatch } from "../memory/agents.js";
import type { AgentStores } from "../memory/agent_stores.js";
import type { SessionEvent } from "../memory/events.js";
import * as protocol from "../protocol/index.js";
import type { AgentWorker } from "./agent_worker.js";
import { Daemon, type MsgEncoder } from "./daemon.js";
import { errMsg } from "./handlers_operator.js";
import { knownRole, newConversationFromAgent } from "./handlers.js";
import { adoptImportedAgentDatabase } from "./agent_identity.js";
import { createHash } from "node:crypto";

import { HostAbiVersion, adoptLoop, sha256Of } from "./loop_blob.js";
import "../memory/loop_blobs.js";
import "../memory/loop_sources.js";
import { loopCompiler } from "../toolchain/javy.js";
import { patchClass } from "../util/patch.js";

// sha256OfText content-addresses an authored loop's source.
function sha256OfText(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

// The agent_* verbs are also attached to the Daemon class (augmentation +
// prototype assignment) for daemon.ts's method-style dispatch; the standalone
// functions above are the same handlers with the daemon as first argument.
declare module "./daemon.js" {
  interface Daemon {
    handleAgentList(enc: MsgEncoder): void;
    handleAgentGet(enc: MsgEncoder, id: string): void;
    handleAgentCreate(enc: MsgEncoder, payload: unknown): void;
    handleAgentUpdate(enc: MsgEncoder, id: string, payload: unknown): void;
    handleAgentDelete(enc: MsgEncoder, id: string): void;
    handleAgentRun(enc: MsgEncoder, id: string, interactive: boolean): Promise<void>;
    handleAgentExport(enc: MsgEncoder, id: string): Promise<void>;
    handleAgentImport(enc: MsgEncoder, payload: unknown): Promise<void>;
    handleAgentApprove(enc: MsgEncoder, id: string): Promise<void>;
    handleAgentLoopGet(enc: MsgEncoder, id: string): Promise<void>;
    handleAgentLoopAdopt(enc: MsgEncoder, id: string, blob: unknown): Promise<void>;
    handleAgentLoopRollback(enc: MsgEncoder, id: string): Promise<void>;
    handleAgentLoopWrite(enc: MsgEncoder, id: string, loop: unknown): Promise<void>;
  }
}

// replyErr encodes err as an error message, the way the Go handlers do with
// enc.Encode(protocol.NewErrorMsg(err.Error())).
function replyErr(enc: MsgEncoder, err: unknown): void {
  enc.encode(protocol.newErrorMsg(errMsg(err)));
}

// goJSONType names a parsed JSON value the way Go's encoding/json error text
// does ("array", "number", …), for the invalid-payload messages.
function goJSONType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v; // "string" | "number" | "boolean" | "object"
}

// parseRawJSON is Go's `json.RawMessage(text)`: the parsed JSON value, which
// JSON.stringify re-embeds raw on the wire, same as Go. A stored value is
// always json.Marshal output, so the parse cannot fail in practice; on failure
// the field is left unset (Go would fail the whole marshal, yielding "").
function parseRawJSON(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// toWireAgent converts a store row to its wire form; the JSON-text columns
// become the definition's raw fields.
function toWireAgent(a: Agent): protocol.Agent {
  const def: protocol.AgentDefinition = { name: a.name, role: a.role, context: a.context };
  if (a.skills !== "") {
    // Go: _ = json.Unmarshal([]byte(a.Skills), &def.Skills) — a failed parse
    // leaves the nil slice, which omitempty drops from the wire.
    try {
      const v: unknown = JSON.parse(a.skills);
      if (v !== null && Array.isArray(v) && v.every((x) => typeof x === "string" || x === null)) {
        def.skills = v.map((x) => (typeof x === "string" ? x : ""));
      }
      // v === null unmarshals to the nil slice successfully: field omitted
    } catch {
      // leave unset
    }
  }
  if (a.self_model !== "") {
    def.self_model = parseRawJSON(a.self_model);
  }
  if (a.reflection !== "") {
    def.reflection = parseRawJSON(a.reflection);
  }
  return {
    id: a.id,
    version: a.version,
    status: a.status,
    definition: def,
    created_at: a.created_at,
    updated_at: a.updated_at,
  };
}

function agentStoreErr(enc: MsgEncoder): void {
  enc.encode(protocol.newErrorMsg("agent store is not enabled here"));
}

export function handleAgentList(d: Daemon, enc: MsgEncoder): void {
  const store = d.store;
  if (store == null) {
    agentStoreErr(enc);
    return;
  }
  let agents: Agent[] | null;
  try {
    agents = store.agentList();
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  const out = (agents ?? []).map(toWireAgent);
  enc.encode(protocol.newTextMsg(protocol.TypeAgentList, JSON.stringify(out)));
}

export function handleAgentGet(d: Daemon, enc: MsgEncoder, id: string): void {
  const store = d.store;
  if (store == null) {
    agentStoreErr(enc);
    return;
  }
  let a: Agent | null, ok: boolean;
  try {
    [a, ok] = store.agentGet(id);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  if (!ok) {
    enc.encode(protocol.newErrorMsg(`agent ${JSON.stringify(id)} not found`));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeAgentGet, JSON.stringify(toWireAgent(a as Agent))));
}

export function handleAgentCreate(d: Daemon, enc: MsgEncoder, payload: unknown): void {
  const store = d.store;
  if (store == null) {
    agentStoreErr(enc);
    return;
  }
  let def: protocol.AgentDefinition;
  if (payload === null || payload === undefined) {
    def = { name: "" }; // Go: unmarshaling null leaves the zero struct
  } else if (typeof payload === "object" && !Array.isArray(payload)) {
    def = payload as protocol.AgentDefinition;
  } else {
    enc.encode(
      protocol.newErrorMsg(
        `agent_create: invalid definition JSON: json: cannot unmarshal ${goJSONType(payload)} into Go value of type protocol.AgentDefinition`,
      ),
    );
    return;
  }
  // Go: json.Marshal of the definition fields — a nil slice/RawMessage marshals
  // to "null", so the store receives JSON text either way.
  const skills = JSON.stringify(def.skills ?? null);
  const selfModel = JSON.stringify(def.self_model ?? null);
  const reflection = JSON.stringify(def.reflection ?? null);
  const context = def.context ?? "";
  if (context !== "" && context !== protocol.ContextModeTrim && context !== protocol.ContextModeCompact) {
    enc.encode(protocol.newErrorMsg(`agent_create: unknown context mode ${JSON.stringify(context)}`));
    return;
  }
  let a: Agent;
  try {
    a = store.agentCreate(def.name, def.role ?? "", skills, selfModel, reflection, context);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeAgentCreate, JSON.stringify(toWireAgent(a))));
}

export function handleAgentUpdate(d: Daemon, enc: MsgEncoder, id: string, payload: unknown): void {
  const store = d.store;
  if (store == null) {
    agentStoreErr(enc);
    return;
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    enc.encode(
      protocol.newErrorMsg(
        `agent_update: invalid patch JSON: json: cannot unmarshal ${goJSONType(payload)} into Go value of type map[string]json.RawMessage`,
      ),
    );
    return;
  }
  const fields = payload as Record<string, unknown>;
  const p: AgentPatch = {};
  for (const [k, v] of Object.entries(fields)) {
    switch (k) {
      case "name":
      case "role": {
        // Go: var s string; if json.Unmarshal(v, &s) == nil { p.Name/Role = &s }
        // — null unmarshals to the zero string without error, so it assigns "".
        if (v === null || typeof v === "string") {
          const s = v === null ? "" : v;
          if (k === "name") p.name = s;
          else p.role = s;
        }
        break;
      }
      case "skills":
      case "self_model":
      case "reflection": {
        // Go: s := string(v) — the raw JSON text of the value, verbatim.
        const s = JSON.stringify(v);
        if (k === "skills") p.skills = s;
        else if (k === "self_model") p.selfModel = s;
        else p.reflection = s;
        break;
      }
      case "context": {
        if (v === null || typeof v === "string") {
          p.context = v === null ? "" : v;
        }
        break;
      }
    }
  }
  let a: Agent | null, ok: boolean;
  try {
    [a, ok] = store.agentUpdate(id, p);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  if (!ok) {
    enc.encode(protocol.newErrorMsg(`agent ${JSON.stringify(id)} not found`));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeAgentUpdate, JSON.stringify(toWireAgent(a as Agent))));
}

export function handleAgentDelete(d: Daemon, enc: MsgEncoder, id: string): void {
  const store = d.store;
  if (store == null) {
    agentStoreErr(enc);
    return;
  }
  let ok: boolean;
  try {
    ok = store.agentDelete(id);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  if (!ok) {
    enc.encode(protocol.newErrorMsg(`agent ${JSON.stringify(id)} not found`));
    return;
  }
  enc.encode(protocol.newTextMsg(protocol.TypeAgentDelete, "deleted " + id));
}

// handleAgentRun starts a conversation from the stored agent's definition: the
// agent's role names the conversation's role (Q12 — running an agent is a
// conversation created from its bundle, no new session kind). A staged (imported,
// unapproved) agent is refused (Q30).
export async function handleAgentRun(d: Daemon, enc: MsgEncoder, id: string, interactive: boolean): Promise<void> {
  const store = d.store;
  if (store == null) {
    agentStoreErr(enc);
    return;
  }
  let a: Agent | null, ok: boolean;
  try {
    [a, ok] = store.agentGet(id);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  if (!ok) {
    enc.encode(protocol.newErrorMsg(`agent ${JSON.stringify(id)} not found`));
    return;
  }
  if ((a as Agent).status === AgentStaged) {
    enc.encode(
      protocol.newErrorMsg(`agent ${JSON.stringify(id)} is staged (imported); approve it with agent_approve first`),
    );
    return;
  }
  let cid: string;
  try {
    cid = await newConversationFromAgent(d, interactive, (a as Agent).role, id);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  let role = (a as Agent).role;
  await d.mu.withLock(() => {
    const w: AgentWorker | undefined = d.sessions[cid];
    if (w != null) {
      role = (w as unknown as { role(): string }).role(); // role is attached to AgentWorker's prototype in agent_worker.ts
    }
  });
  const raw = JSON.stringify({
    agent_id: id,
    conversation_id: cid,
    role,
  } satisfies protocol.AgentRunResult);
  enc.encode(protocol.newTextMsg(protocol.TypeAgentRun, raw));
}

// handleAgentExport renders the agent as a bundle tar (manifest only in phase 2;
// the agent's database joins the bundle in phase 3, Q6).
export async function handleAgentExport(d: Daemon, enc: MsgEncoder, id: string): Promise<void> {
  const store = d.store;
  if (store == null) {
    agentStoreErr(enc);
    return;
  }
  let a: Agent | null, ok: boolean;
  try {
    [a, ok] = store.agentGet(id);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  if (!ok) {
    enc.encode(protocol.newErrorMsg(`agent ${JSON.stringify(id)} not found`));
    return;
  }
  // The bundle carries the agent's whole database (§1): snapshot it with the
  // online backup (VACUUM INTO), never a naive copy of a hot file. The
  // manifest records the snapshot's hash and size, validated at import (§8).
  let dbBytes: Uint8Array | null = null;
  const mgrs = store as unknown as { agentStores?: () => AgentStores } | null;
  if (mgrs != null && typeof mgrs.agentStores === "function") {
    const stores = mgrs.agentStores();
    try {
      const st = await stores.agentStore(id);
      const tmp = path.join(os.tmpdir(), `nine-export-${id}-${process.pid}-${Date.now()}.db`);
      try {
        await st.backupTo(tmp);
        dbBytes = new Uint8Array(await readFile(tmp));
      } finally {
        await rm(tmp, { force: true });
      }
    } catch {
      // Go: the chain is `if err == nil` at each step, so any failure leaves
      // dbBytes nil and the bundle is manifest-only.
    }
  }
  let tarBytes: Uint8Array;
  try {
    tarBytes = agentBundleTarWithDB(a as Agent, dbBytes);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  const raw = JSON.stringify({
    filename: (a as Agent).name + ".agent.tar",
    tar_base64: Buffer.from(tarBytes).toString("base64"),
  } satisfies protocol.AgentExportResult);
  enc.encode(protocol.newTextMsg(protocol.TypeAgentExport, raw));
}

// decodeBase64Strict is Go's base64.StdEncoding.DecodeString: the alphabet is
// A–Z a–z 0–9 + / with = padding, the length a multiple of 4, and any violation
// fails with "illegal base64 data at input byte N" (N = the offending byte).
function decodeBase64Strict(s: string): Uint8Array {
  const len = s.length;
  if (len % 4 !== 0) {
    throw new Error(`illegal base64 data at input byte ${len - (len % 4)}`);
  }
  for (let i = 0; i < len; i++) {
    const c = s.charAt(i);
    if (c === "=") {
      // padding is legal only in the final quad's last two positions, and a
      // '=' in the third position requires one in the fourth
      if (i < len - 2 || (i === len - 2 && s.charAt(len - 1) !== "=")) {
        throw new Error(`illegal base64 data at input byte ${i}`);
      }
    } else if (!/[A-Za-z0-9+/]/.test(c)) {
      throw new Error(`illegal base64 data at input byte ${i}`);
    }
  }
  return new Uint8Array(Buffer.from(s, "base64"));
}

// handleAgentImport imports a bundle tar: the manifest is validated, the agent
// is created staged (Q30) — it cannot run until agent_approve — and, when the
// bundle carries the agent's database, the validated snapshot (§8: hash and
// size) is written as the staged agent's file. Nothing in it executes on
// import; the file keeps its source daemon's recorded ID, so it arrives
// unrecognized (§7a) and agent_approve adopts it. The import is journaled so
// the audit trail shows what entered the daemon.
export async function handleAgentImport(d: Daemon, enc: MsgEncoder, payload: unknown): Promise<void> {
  const store = d.store;
  if (store == null) {
    agentStoreErr(enc);
    return;
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    enc.encode(
      protocol.newErrorMsg(
        `agent_import: invalid payload JSON: json: cannot unmarshal ${goJSONType(payload)} into Go value of type protocol.AgentImportRequest`,
      ),
    );
    return;
  }
  const req = payload as protocol.AgentImportRequest;
  let tarBytes: Uint8Array;
  try {
    tarBytes = decodeBase64Strict(req.tar_base64 ?? "");
  } catch (err) {
    enc.encode(protocol.newErrorMsg("agent_import: tar_base64 is not base64: " + errMsg(err)));
    return;
  }
  let manifest: AgentManifest;
  let db: Uint8Array | null;
  try {
    ({ manifest, db } = parseAgentBundleTarWithDB(tarBytes));
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  if (manifest.role != null && manifest.role !== "" && !knownRole(d, manifest.role)) {
    enc.encode(
      protocol.newErrorMsg(`agent bundle: unknown role ${JSON.stringify(manifest.role)} (roles_list shows the registry)`),
    );
    return;
  }
  // Go: string(manifest.Skills) is the raw JSON text ("" when absent → "[]").
  let skills = manifest.skills === undefined ? "" : JSON.stringify(manifest.skills);
  if (skills === "") {
    skills = "[]";
  }
  const selfModel = manifest.self_model === undefined ? "" : JSON.stringify(manifest.self_model);
  const reflection = manifest.reflection === undefined ? "" : JSON.stringify(manifest.reflection);
  let a: Agent;
  try {
    a = store.agentCreateWithStatus(manifest.name, manifest.role ?? "", skills, selfModel, reflection, "", AgentStaged);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  // The agent's database is the agent (§1): write the validated snapshot as the
  // staged agent's file, so what the bundle carried — conversations, skills,
  // version history — is what agent_approve adopts. Nothing executes on import
  // (§8): a staged agent cannot run, and the file keeps its source daemon's
  // recorded ID (§7a) until approve.
  if (db !== null && db.length > 0) {
    const mgrs = store as unknown as { agentStores?: () => AgentStores } | null;
    if (mgrs != null && typeof mgrs.agentStores === "function") {
      try {
        const stores = mgrs.agentStores();
        await stores.writeAgentDB(a.id, db);
      } catch (err) {
        replyErr(enc, new Error(`agent import: write agent.db: ${errMsg(err)}`));
        return;
      }
    }
  }
  if (d.sink != null) {
    d.sink.append({
      agent_id: "operator",
      span_id: "",
      type: "agent_imported",
      payload: { id: a.id, name: a.name, role: a.role, source_agent: manifest.source_agent_id },
    } satisfies SessionEvent);
  }
  enc.encode(protocol.newTextMsg(protocol.TypeAgentImport, JSON.stringify(toWireAgent(a))));
}

// handleAgentApprove moves a staged (imported) agent to active (Q30), journals
// it, and — when the bundle carried a database — adopts that database as this
// daemon's own (§7a): the roster ID is written into the file and its internal
// keys re-keyed, so the agent is recognized from here on. Approving an import
// is the operator's explicit act (§8); it is what makes the file ours.
export async function handleAgentApprove(d: Daemon, enc: MsgEncoder, id: string): Promise<void> {
  const store = d.store;
  if (store == null) {
    agentStoreErr(enc);
    return;
  }
  let a: Agent | null, ok: boolean;
  try {
    [a, ok] = store.agentApprove(id);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  if (!ok) {
    enc.encode(protocol.newErrorMsg(`agent ${JSON.stringify(id)} not found`));
    return;
  }
  // Adopt the imported database, when there is one: write the roster ID into
  // the file, re-key its history to it, and teach the session index which
  // sessions it holds (§7a, §1).
  const mgrs = store as unknown as { agentStores?: () => AgentStores } | null;
  if (mgrs != null && typeof mgrs.agentStores === "function") {
    try {
      await adoptImportedAgentDatabase(mgrs.agentStores(), id);
    } catch (err) {
      replyErr(enc, new Error(`agent approve: adopt database: ${errMsg(err)}`));
      return;
    }
  }
  if (d.sink != null) {
    d.sink.append({
      agent_id: "operator",
      span_id: "",
      type: "agent_approved",
      payload: { id: (a as Agent).id, name: (a as Agent).name },
    } satisfies SessionEvent);
  }
  enc.encode(protocol.newTextMsg(protocol.TypeAgentApprove, JSON.stringify(toWireAgent(a as Agent))));
}

// Method-style attachments on Daemon, delegating to the standalone functions.
patchClass(() => Daemon, "handleAgentList", function (this: Daemon, enc: MsgEncoder): void {
  handleAgentList(this, enc);
});
patchClass(() => Daemon, "handleAgentGet", function (this: Daemon, enc: MsgEncoder, id: string): void {
  handleAgentGet(this, enc, id);
});
patchClass(() => Daemon, "handleAgentCreate", function (this: Daemon, enc: MsgEncoder, payload: unknown): void {
  handleAgentCreate(this, enc, payload);
});
patchClass(() => Daemon, "handleAgentUpdate", function (this: Daemon, enc: MsgEncoder, id: string, payload: unknown): void {
  handleAgentUpdate(this, enc, id, payload);
});
patchClass(() => Daemon, "handleAgentDelete", function (this: Daemon, enc: MsgEncoder, id: string): void {
  handleAgentDelete(this, enc, id);
});
patchClass(() => Daemon, "handleAgentRun", function (this: Daemon,
  enc: MsgEncoder,
  id: string,
  interactive: boolean,
): Promise<void> {
  return handleAgentRun(this, enc, id, interactive);
});
patchClass(() => Daemon, "handleAgentExport", function (this: Daemon, enc: MsgEncoder, id: string): Promise<void> {
  return handleAgentExport(this, enc, id);
});
patchClass(() => Daemon, "handleAgentImport", function (this: Daemon, enc: MsgEncoder, payload: unknown): Promise<void> {
  return handleAgentImport(this, enc, payload);
});
patchClass(() => Daemon, "handleAgentApprove", function (this: Daemon, enc: MsgEncoder, id: string): Promise<void> {
  return handleAgentApprove(this, enc, id);
});

// agentLoopStore resolves the agent's own database for the loop verbs: the
// loop blobs live there (§2), so the verbs read and write them through the
// store router's manager. Returns null when the store surface or the agent
// is missing (the caller replies the error).
async function agentLoopStore(d: Daemon, id: string): Promise<{ stores: AgentStores; agentID: string } | null> {
  const store = d.store;
  if (store == null) {
    return null;
  }
  const mgrs = store as unknown as { agentStores?: () => AgentStores; agentGet?: (id: string) => [Agent | null, boolean] };
  if (mgrs.agentStores == null || typeof mgrs.agentStores !== "function") {
    return null;
  }
  const stores = mgrs.agentStores();
  try {
    const [a, ok] = stores.registry().agentGet(id);
    if (!ok || a == null) {
      return null;
    }
  } catch {
    return null;
  }
  const st = await stores.agentStore(id);
  return { stores, agentID: id };
}

// handleAgentLoopGet returns the agent's current loop: the blob's content
// address, provenance, capability declarations, host ABI and adoption state
// (§2). The bytes stay in the agent's database; the wire carries the
// description.
export async function handleAgentLoopGet(d: Daemon, enc: MsgEncoder, id: string): Promise<void> {
  const loopStore = await agentLoopStore(d, id);
  if (loopStore == null) {
    enc.encode(protocol.newErrorMsg(`agent ${JSON.stringify(id)} not found`));
    return;
  }
  const st = await loopStore.stores.agentStore(loopStore.agentID);
  const cur = st.loopCurrentGet();
  if (cur == null) {
    enc.encode(protocol.newErrorMsg(`agent ${JSON.stringify(id)} holds no loop`));
    return;
  }
  const [b, ok] = st.loopBlobGet(cur.sha256);
  if (!ok) {
    enc.encode(protocol.newErrorMsg(`agent ${JSON.stringify(id)} points at a loop its database does not hold`));
    return;
  }
  let capabilities: string[] = [];
  try {
    capabilities = JSON.parse(b.capabilities || "[]") as string[];
  } catch {
    capabilities = [];
  }
  // The JS source the loop was authored from, when it was (§2): the Builder
  // and the loop tools edit it the way a skill is edited.
  let sourceText = "";
  if (b.origin_hash !== "") {
    const [src, okSrc] = st.loopSourceGet(b.origin_hash);
    if (okSrc) {
      sourceText = src.source;
    }
  }
  const out: protocol.AgentLoop = {
    sha256: b.sha256,
    size: b.size,
    format: b.format,
    host_abi: b.host_abi,
    capabilities,
    source: b.source,
    author: b.author,
    origin_hash: b.origin_hash,
    toolchain: b.toolchain,
    created_at: b.created_at,
    status: cur.status,
    rollback_to: cur.rollback_to,
    source_sha256: b.origin_hash,
    source_text: sourceText,
  };
  enc.encode(protocol.newTextMsg(protocol.TypeAgentLoopGet, JSON.stringify(out)));
}

// handleAgentLoopAdopt records a new loop for the agent and enters probation
// (§2). The blob arrives base64 with its provenance, capability declarations
// and the host ABI it targeted; the daemon hashes the content itself — the
// content address is computed, never taken on trust — and refuses a loop
// built against a different host ABI rather than running it silently
// adapted. Adoption is the operator's review: the declarations shown here
// are what the loop may do.
export async function handleAgentLoopAdopt(d: Daemon, enc: MsgEncoder, id: string, blob: unknown): Promise<void> {
  const loopStore = await agentLoopStore(d, id);
  if (loopStore == null) {
    enc.encode(protocol.newErrorMsg(`agent ${JSON.stringify(id)} not found`));
    return;
  }
  const req = blob as {
    blob_base64?: string;
    format?: string;
    host_abi?: number;
    capabilities?: unknown;
    source?: string;
    author?: string;
    origin_hash?: string;
    toolchain?: string;
  };
  if ((req?.blob_base64 ?? "") === "") {
    enc.encode(protocol.newErrorMsg("loop adoption requires blob_base64"));
    return;
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(Buffer.from(req.blob_base64!, "base64"));
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  if (bytes.length === 0) {
    enc.encode(protocol.newErrorMsg("loop adoption requires a non-empty blob"));
    return;
  }
  if (req.host_abi !== HostAbiVersion) {
    enc.encode(
      protocol.newErrorMsg(
        `loop was built against host ABI ${JSON.stringify(req.host_abi ?? 0)}, this daemon provides ${HostAbiVersion}; rebuild or re-approve the loop`,
      ),
    );
    return;
  }
  let capabilities = "[]";
  if (Array.isArray(req.capabilities)) {
    capabilities = JSON.stringify(req.capabilities.filter((c) => typeof c === "string"));
  }
  const format = req.format === "wasip2" ? "wasip2" : "wasip1";
  const sha = sha256Of(bytes);
  const st = await loopStore.stores.agentStore(loopStore.agentID);
  try {
    adoptLoop(st, {
      sha256: sha,
      size: bytes.length,
      format,
      host_abi: req.host_abi!,
      capabilities,
      source: req.source === "" || req.source == null ? "operator" : req.source,
      author: req.author ?? "",
      origin_hash: req.origin_hash ?? "",
      toolchain: req.toolchain ?? "",
      blob: bytes,
    });
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  st.journalState(id, "loop_adopted", { sha256: sha, source: req.source ?? "operator", format });
  enc.encode(
    protocol.newTextMsg(
      protocol.TypeAgentLoopAdopt,
      `adopted loop ${sha} for ${id}; it runs under probation first — a failing first run rolls the agent back`,
    ),
  );
}

// handleAgentLoopRollback rolls the agent back to the loop its adoption
// displaced (§2): an explicit operator act, the same floor a failed probation
// falls to.
export async function handleAgentLoopRollback(d: Daemon, enc: MsgEncoder, id: string): Promise<void> {
  const loopStore = await agentLoopStore(d, id);
  if (loopStore == null) {
    enc.encode(protocol.newErrorMsg(`agent ${JSON.stringify(id)} not found`));
    return;
  }
  const st = await loopStore.stores.agentStore(loopStore.agentID);
  const cur = st.loopCurrentGet();
  if (cur == null) {
    enc.encode(protocol.newErrorMsg(`agent ${JSON.stringify(id)} holds no loop`));
    return;
  }
  if (cur.rollback_to === "") {
    enc.encode(protocol.newErrorMsg(`agent ${JSON.stringify(id)} has no earlier loop to roll back to`));
    return;
  }
  const [prev, ok] = st.loopBlobGet(cur.rollback_to);
  if (!ok) {
    enc.encode(protocol.newErrorMsg(`the rollback target ${cur.rollback_to} is not in the agent's database`));
    return;
  }
  st.loopCurrentSet(prev.sha256, "active", "");
  st.journalState(id, "loop_rolled_back", { from: cur.sha256, to: prev.sha256 });
  enc.encode(protocol.newTextMsg(protocol.TypeAgentLoopRollback, `rolled ${id} back to loop ${prev.sha256}`));
}

// handleAgentLoopWrite authors a loop from JS source (§2): the source is
// recorded in the agent's database — it is agent state, edited the way a skill
// is — and the daemon-side Javy toolchain compiles it (never client-side, and
// never an agent-run compiler: the agent hands over source, the toolchain
// hands back a blob). The blob is adopted into probation with the source's
// hash as provenance. The wire is an operator surface, so this adoption is
// the operator's review of the declarations; the model-facing loop_write tool
// applies the §2 authoring rule (held capabilities) before it gets here.
export async function handleAgentLoopWrite(d: Daemon, enc: MsgEncoder, id: string, loop: unknown): Promise<void> {
  const loopStore = await agentLoopStore(d, id);
  if (loopStore == null) {
    enc.encode(protocol.newErrorMsg(`agent ${JSON.stringify(id)} not found`));
    return;
  }
  const req = loop as { source?: string; capabilities?: unknown; author?: string; format?: string };
  const source = req?.source ?? "";
  if (source === "") {
    enc.encode(protocol.newErrorMsg("loop authoring requires source"));
    return;
  }
  let capabilities: string[] = [];
  if (Array.isArray(req.capabilities)) {
    capabilities = req.capabilities.filter((c) => typeof c === "string");
  }
  const author = req.author === "agent" ? "agent" : "operator";
  let compiled: { bytes: Uint8Array; toolchain: string };
  try {
    compiled = await loopCompiler(source);
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  const sourceHash = sha256OfText(source);
  const sha = sha256Of(compiled.bytes);
  const st = await loopStore.stores.agentStore(loopStore.agentID);
  try {
    st.loopSourcePut({
      sha256: sourceHash,
      source,
      capabilities: JSON.stringify(capabilities),
      toolchain: compiled.toolchain,
      created_at: "",
    });
    adoptLoop(st, {
      sha256: sha,
      size: compiled.bytes.length,
      format: req.format === "wasip2" ? "wasip2" : "wasip1",
      host_abi: HostAbiVersion,
      capabilities: JSON.stringify(capabilities),
      source: author,
      author: author === "agent" ? id : "",
      origin_hash: sourceHash,
      toolchain: compiled.toolchain,
      blob: compiled.bytes,
    });
  } catch (err) {
    replyErr(enc, err);
    return;
  }
  st.journalState(id, "loop_authored", { sha256: sha, source_sha256: sourceHash, toolchain: compiled.toolchain, author });
  enc.encode(
    protocol.newTextMsg(
      protocol.TypeAgentLoopWrite,
      `authored loop ${sha} for ${id} (${compiled.toolchain}); it runs under probation first — a failing first run rolls the agent back`,
    ),
  );
}

patchClass(() => Daemon, "handleAgentLoopGet", function (this: Daemon, enc: MsgEncoder, id: string): Promise<void> {
  return handleAgentLoopGet(this, enc, id);
});
patchClass(() => Daemon, "handleAgentLoopAdopt", function (this: Daemon, enc: MsgEncoder, id: string, blob: unknown): Promise<void> {
  return handleAgentLoopAdopt(this, enc, id, blob);
});
patchClass(() => Daemon, "handleAgentLoopRollback", function (this: Daemon, enc: MsgEncoder, id: string): Promise<void> {
  return handleAgentLoopRollback(this, enc, id);
});
patchClass(() => Daemon, "handleAgentLoopWrite", function (this: Daemon, enc: MsgEncoder, id: string, loop: unknown): Promise<void> {
  return handleAgentLoopWrite(this, enc, id, loop);
});
