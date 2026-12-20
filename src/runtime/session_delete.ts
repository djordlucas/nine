import { log } from "../util/logger.js";
import { JobBackendPlugin } from "../memory/jobs.js";
import { SessionDeleteCounts } from "../memory/sessions.js";
import { Daemon } from "./daemon.js";
import { resolveID } from "./handlers.js";
import { patchClassAssignMethods } from "../util/patch.js";

// DefaultSessionRetentionDays is how long an abandoned session is kept when
// [daemon] session_retention_days is unset. Ten days is long enough that a
// conversation someone means to come back to on Monday survives a week away, and
// short enough that a daemon left running does not accumulate history forever.
export const DefaultSessionRetentionDays = 10;
// camelCase alias: cmd/nine/daemon.ts reads runtime.defaultSessionRetentionDays.
export { DefaultSessionRetentionDays as defaultSessionRetentionDays };

// sessionReapIntervalMs is how often the reaper looks. Retention is measured in
// days, so looking more than daily buys nothing.
const sessionReapIntervalMs = 24 * 3_600_000; // 24 * time.Hour

declare module "./daemon.js" {
  interface Daemon {
    deleteSession(signal: AbortSignal | undefined, agentID: string): Promise<SessionDeleteCounts>;
  }
}

// DeleteSession erases a session: it stops the running worker, then removes the
// conversation and everything keyed to it.
//
// This is deliberately a different verb from `session stop`, which ends a
// session and archives it — the transcript, the journal, and any notifications
// survive a stop. Delete is the one operation in Nine that destroys history, so
// it is separate, it is reported in full, and nothing calls it implicitly.
//
// Ordering matters. The worker is stopped first, so nothing writes a checkpoint
// or a journal row into the rows about to be removed; outstanding plugin jobs
// are cancelled next, because their goroutines live in another process and
// deleting a registry row cannot reach them; the cascade runs last, in one
// transaction.
export async function deleteSession(d: Daemon, signal: AbortSignal | undefined, agentID: string): Promise<SessionDeleteCounts> {
  if (d.store === null) {
    throw new Error("session deletion requires a configured store");
  }
  const id = resolveID(d, agentID);

  const [sum, found] = d.store.sessionGet(id);
  if (!found || sum === null) {
    throw new Error(`session ${agentID} not found`);
  }

  // Stop the worker and drop it from the live maps before touching the rows.
  const w = await d.mu.withLock(() => {
    const w = d.sessions[id];
    delete d.sessions[id];
    delete d.names[id];
    return w;
  });
  if (w !== undefined) {
    await w.stop();
  }

  await cancelPluginJobsFor(d, signal, id);

  const counts = d.store.sessionDelete(id);

  // Logged field by field rather than as a total: this is the audit record of
  // an irreversible act, and "deleted session X" does not say what was in it.
  log.info(
    "session deleted",
    "id", id,
    "name", sum.name ?? "",
    "age_seconds", sum.age_seconds,
    "events", counts.events,
    "notifications", counts.notifications,
    "user_notifications", counts.user_notifications,
    "related", counts.related,
    "human_requests", counts.human_requests,
    "tool_state", counts.tool_state,
    "jobs", counts.jobs,
    "rows_total", counts.total(),
  );
  return counts;
}

// cancelPluginJobsFor asks the plugins to stop any job this session owns.
//
// Best-effort by nature: a plugin job is a goroutine in another process, so the
// most the daemon can do is ask. A *tool* job needs nothing here — deleting its
// row is the cancellation, since the sweeper finds nothing to call.
async function cancelPluginJobsFor(d: Daemon, signal: AbortSignal | undefined, id: string): Promise<void> {
  if (d.mgr === null || d.store === null) {
    return;
  }
  const jobs = d.store.jobsRunning() ?? [];
  for (const j of jobs) {
    if (j.owner_id !== id || j.backend !== JobBackendPlugin) {
      continue;
    }
    const p = await d.mgr.pluginByName(j.plugin);
    if (p !== null) {
      try {
        await d.mgr.jobCancel(signal, p, j.backend_ref);
      } catch (err) {
        log.warn("could not cancel a plugin job for a deleted session", "id", id, "handle", j.handle, "err", err);
      }
    }
  }
}

// RunSessionReaper deletes abandoned sessions once at startup and daily
// thereafter, until the signal aborts. retentionDays <= 0 disables it entirely.
//
// What it will not take is the point (memory.SessionsReapable): a session whose
// id matches an active goal, or one carrying an active session plan. Both are
// idle *by design* — a standing agent that wakes weekly looks abandoned after
// ten days precisely because it is working correctly.
export async function runSessionReaper(signal: AbortSignal | undefined, d: Daemon, retentionDays: number): Promise<void> {
  if (d === null || d.store === null || retentionDays <= 0) {
    return;
  }
  const retentionMs = retentionDays * 24 * 3_600_000;

  await reapSessions(d, signal, retentionMs);
  const timer = setInterval(() => {
    void reapSessions(d, signal, retentionMs);
  }, sessionReapIntervalMs);
  try {
    await new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
  } finally {
    clearInterval(timer);
  }
}

async function reapSessions(d: Daemon, signal: AbortSignal | undefined, retentionMs: number): Promise<void> {
  if (d.store === null) return;
  const stale = d.store.sessionsReapable(retentionMs) ?? [];
  for (const s of stale) {
    // A session that came alive between the query and now is no longer
    // abandoned, and taking it would delete something a human is looking at.
    const running = await d.mu.withLock(() => d.sessions[s.id] !== undefined);
    if (running) {
      continue;
    }
    try {
      await deleteSession(d, signal, s.id);
    } catch (err) {
      log.warn("session reap: delete", "id", s.id, "err", err);
    }
  }
}

// Wire deleteSession onto Daemon.prototype (handlers.ts calls d.deleteSession(...)).
patchClassAssignMethods(() => Daemon, { deleteSession });
