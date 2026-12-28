// The agent's loop runtime as agent state (adr/agent-db-consolidation.md §2):
// a content-addressed wasm blob stored in the agent's own database, extracted
// to a daemon-managed cache directory to execute, with the hash re-verified
// on every extraction — never the shared workspace — and the host ABI it was
// built against declared on the row, so a mismatched daemon refuses to run it
// instead of adapting it silently.
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { agentModule } from "../wasmassets/embed.js";
import { nowText } from "../memory/time.js";
import type { AgentStores } from "../memory/agent_stores.js";
import type { Store } from "../memory/db.js";
import { LoopSourceStock, LoopStatusActive, LoopStatusProbation } from "../memory/loop_blobs.js";
import "../memory/loop_blobs.js";
import "../memory/kv.js";
import "../memory/agent_stores.js";

// HostAbiVersion is the wasmrunner host interface this daemon builds. A blob
// built against another version is refused — a hard error, resolved by
// rebuilding or re-approving the loop (§2).
export const HostAbiVersion = 1;

// LoopsMigrationFlag marks a registry whose agents have been provisioned
// with the daemon's stock loop blob, once.
export const LoopsMigrationFlag = "migrated/loop_blobs_to_agent_stores";

// LoopBytes is a resolved loop ready to execute: the verified bytes and the
// extracted module's path (the runner reads a file, so the extraction is the
// point).
export interface LoopBytes {
  bytes: Uint8Array;
  format: string;
  sha256: string;
  extractedPath: string;
}

// sha256Of is the blob's content address.
export function sha256Of(b: Uint8Array): string {
  return createHash("sha256").update(b).digest("hex");
}

// stockLoop resolves the daemon's bundled runtime: the operator-configured
// module path first, then the wasip2/wasip1 assets embedded beside the
// binary. Null when this build ships no agent module (the default build):
// agents without a loop keep the daemon's run-time default and get no blob.
export async function stockLoop(configuredPath: string): Promise<{ bytes: Uint8Array; format: string } | null> {
  if (configuredPath !== "") {
    try {
      const format = configuredPath.endsWith("wasip2.wasm") ? "wasip2" : "wasip1";
      return { bytes: new Uint8Array(await readFile(configuredPath)), format };
    } catch {
      return null;
    }
  }
  const [b, format] = await agentModule();
  if (b == null) {
    return null;
  }
  return { bytes: b, format };
}

// stockLoopSource is the operator-configured module path the daemon was
// assembled with; setStockLoopSource lets agent creation provision the same
// stock blob the boot pass uses.
let stockLoopSource = "";
export function setStockLoopSource(configuredPath: string): void {
  stockLoopSource = configuredPath;
}

// writeStockLoop records the stock blob as the agent's active loop, when it
// holds none. Shared by the boot pass and agent creation.
async function writeStockLoop(mgr: AgentStores, agentID: string, stock: { bytes: Uint8Array; format: string }): Promise<void> {
  const st = await mgr.agentStore(agentID);
  if (st.loopCurrentGet() !== null) {
    return;
  }
  const hash = sha256Of(stock.bytes);
  st.loopBlobPut({
    sha256: hash,
    size: stock.bytes.length,
    format: stock.format,
    host_abi: HostAbiVersion,
    capabilities: "[]",
    source: LoopSourceStock,
    author: "",
    origin_hash: "",
    toolchain: "daemon build",
    created_at: nowText(),
    blob: stock.bytes,
  });
  st.loopCurrentSet(hash, LoopStatusActive, "");
}

// provisionStockLoopForAgent provisions one newly created agent with the
// daemon's stock loop (§2: a new agent gets the stock blob with provenance
// "daemon build" — the boot pass's once-per-registry flag must not leave
// agents created after boot without it).
export async function provisionStockLoopForAgent(mgr: AgentStores, agentID: string): Promise<void> {
  const stock = await stockLoop(stockLoopSource);
  if (stock === null) {
    return;
  }
  await writeStockLoop(mgr, agentID, stock);
}

// provisionStockLoops records the daemon's stock runtime as every recognized
// agent's loop, once per registry (§2). A build with no agent module provisions
// nothing: the pointer stays unset and the run-time default applies. The
// stock blob is the rollback floor for every later adoption.
export async function provisionStockLoops(mgr: AgentStores, configuredPath: string): Promise<void> {
  setStockLoopSource(configuredPath);
  const reg = mgr.registry();
  // The flag marks the one-time legacy-row migration; the stock provisioning
  // itself is idempotent per agent (writeStockLoop no-ops when a loop is
  // set), so it runs at every boot — otherwise agents created while the
  // roster was empty, or before this build shipped a module, never get the
  // stock blob (the boot reconcile closes the gap, per §2).
  const stock = await stockLoop(configuredPath);
  if (stock !== null) {
    for (const a of reg.agentList() ?? []) {
      await writeStockLoop(mgr, a.id, stock);
    }
  }
  const [, done] = reg.get(LoopsMigrationFlag);
  if (!done) {
    reg.set(LoopsMigrationFlag, nowText());
  }
}

// extractLoop writes the blob to the daemon-managed content-addressed cache
// and re-verifies the hash of what it serves — not only at adoption (§2). The
// cache lives under the daemon's data dir, never the shared workspace. A file
// already in the cache is verified in place: it is read-only by content, so
// rewriting it would only be able to write the same bytes.
export async function extractLoop(cacheDir: string, sha: string, bytes: Uint8Array): Promise<string> {
  const p = path.join(cacheDir, sha + ".wasm");
  const verify = async (): Promise<Uint8Array> => {
    const back = new Uint8Array(await readFile(p));
    if (sha256Of(back) !== sha) {
      await rm(p, { force: true });
      throw new Error(`loop blob ${sha} failed extraction verification in the cache`);
    }
    return back;
  };
  try {
    await verify();
    return p;
  } catch (err) {
    if (err instanceof Error && err.message.includes("verification")) {
      throw err;
    }
    // Absent (or unreadable): fall through and write it.
  }
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  await writeFile(p, bytes, { mode: 0o500 });
  await verify();
  return p;
}

// loopForStore resolves the agent's loop from its own database: the current
// pointer's blob, hash-verified, ABI-checked, extracted. Null when the agent
// holds no loop (the daemon's run-time default applies).
export async function loopForStore(st: Store, cacheDir: string): Promise<LoopBytes | null> {
  const cur = st.loopCurrentGet();
  if (cur === null) {
    return null;
  }
  const [b, ok] = st.loopBlobGet(cur.sha256);
  if (!ok) {
    throw new Error(`the agent's loop ${cur.sha256} is pointed at but not present in its database`);
  }
  if (b.host_abi !== HostAbiVersion) {
    // A hard error by design (§2): a daemon upgrade that changes the
    // interface never adapts agent code silently.
    throw new Error(
      `loop ${cur.sha256} was built against host ABI ${b.host_abi}, this daemon provides ${HostAbiVersion}; rebuild or re-approve the loop`,
    );
  }
  const hash = sha256Of(b.blob);
  if (hash !== cur.sha256) {
    throw new Error(`loop blob ${cur.sha256} failed its hash verification: ${hash}`);
  }
  const extractedPath = await extractLoop(cacheDir, hash, b.blob);
  return { bytes: b.blob, format: b.format, sha256: hash, extractedPath };
}

// adoptLoop records a new loop for the agent and enters probation (§2): the
// blob is written, the pointer moves with the previous loop as the rollback
// target, and the first run decides — pass promotes, failure rolls back.
export function adoptLoop(
  st: Store,
  b: {
    sha256: string;
    size: number;
    format: string;
    host_abi: number;
    capabilities: string;
    source: string;
    author: string;
    origin_hash: string;
    toolchain: string;
    blob: Uint8Array;
  },
): void {
  st.loopBlobPut({ ...b, created_at: nowText() });
  const prev = st.loopCurrentGet();
  st.loopCurrentSet(b.sha256, LoopStatusProbation, prev !== null ? prev.sha256 : "");
}

// loopProbationOutcome settles a probation run: success promotes the loop,
// failure rolls the agent back to its previous loop (the stock blob is the
// floor; no rollback target leaves the agent without a loop, which the
// run-time default covers). Returns the outcome for the operator feed.
export function loopProbationOutcome(st: Store, sha: string, passed: boolean): string {
  const cur = st.loopCurrentGet();
  if (cur === null || cur.sha256 !== sha || cur.status !== LoopStatusProbation) {
    return "";
  }
  if (passed) {
    st.loopCurrentSet(sha, LoopStatusActive, cur.rollback_to);
    return `loop ${sha} passed probation and is the agent's active loop`;
  }
  if (cur.rollback_to !== "") {
    st.loopCurrentSet(cur.rollback_to, LoopStatusActive, "");
    return `loop ${sha} failed probation; the agent rolled back to ${cur.rollback_to}`;
  }
  st.loopCurrentSet(sha, LoopStatusProbation, "");
  return `loop ${sha} failed probation and has no earlier loop to roll back to`;
}
