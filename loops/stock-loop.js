// The stock agent loop, authored in JavaScript against the host interface
// (adr/agent-db-consolidation.md §2): one language and one toolchain serve
// stock and custom loops alike. This source is what the Javy toolchain
// compiles into the stock blob; an agent's custom loop is the same file
// edited the way a skill is edited.
//
// The host interface (the §2 host ABI) is the NDJSON-over-stdio protocol the
// wasm-runner bridges: the host writes one task object per line to stdin and
// the loop writes one result object per line to stdout. The loop declares —
// never grants — what it may reach for; the host enforces.

// HOST_ABI is the wasmrunner host-interface version this loop was built
// against. A daemon that provides another version refuses to run it: a hard
// error, resolved by rebuilding or re-approving, never a silent adaptation.
const HOST_ABI = 1;

// DECLARATIONS are the capabilities this loop may reach for — a declaration,
// never a grant (§2). The stock loop declares nothing: the daemon's grants
// decide what a turn may call.
const DECLARATIONS = [];

// Scheduling primitives of the host ABI (§2b): the loop declares intent and
// the daemon grants and enforces it. `wakeAt` asks the host to schedule the
// next cycle; `yield` ends this one. The stock loop is live policy — it keeps
// deciding to continue until it is done or stopped, which is what "pursue"
// and "reflect" collapse into as loop variants.
function wakeAt(epochSeconds) {
  return { wake_at: epochSeconds };
}
function yieldLoop() {
  return { yield: true };
}

// runCycle is one pass over one task: the stock policy hands the task to the
// host's turn machinery (the model call the daemon drives) and reports. The
// cursor in the task is where the previous cycle left off; returning a
// continue-request keeps the process's cadence, returning a result ends the
// cycle and the trigger decides when the next one starts.
function runCycle(task) {
  const t = task || {};
  if (t.stop) {
    return { result: "stopped", declarations: DECLARATIONS, host_abi: HOST_ABI };
  }
  if (t.cursor && t.cursor.continue !== false && t.budget_remaining > 0) {
    return {
      continue: { reason: t.cursor.reason || "pursue" },
      wake: wakeAt(undefined),
      declarations: DECLARATIONS,
      host_abi: HOST_ABI,
    };
  }
  return {
    result: t.result || "done",
    declarations: DECLARATIONS,
    host_abi: HOST_ABI,
    schedule: t.schedule || null,
  };
}

// The entry contract: the host imports `loop` and drives it. `mode` declares
// the live policy (§2b): "run-until-stopped" is the stock behavior — the loop
// chooses not to yield between cycles until it is done.
export const loop = {
  host_abi: HOST_ABI,
  mode: "run-until-stopped",
  declarations: DECLARATIONS,
  run: runCycle,
};
