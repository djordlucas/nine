// The journal is split by origin (adr/agent-db-consolidation.md §6a): agent
// events live in each agent's own database, daemon events in the registry.
// The CLI reads the journal with the daemon down (nine trace, nine replay,
// nine reflections), so it resolves the files itself: the registry, then
// every per-agent database beside it, merged on the shared seq order the
// daemon assigns daemon-wide.
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { openReadOnly, type Store } from "../memory/db.js";
import type { SessionEvent } from "../memory/events.js";
import { errorMessage } from "../memory/db.js";
import { log } from "../util/logger.js";

// openJournalStores opens the registry at dbPath and every per-agent database
// beside it, read-only. Files that cannot be opened are skipped: a trace must
// survive a half-written agents/ directory, not fail on it.
export async function openJournalStores(dbPath: string): Promise<Store[]> {
  const stores: Store[] = [];
  stores.push(await openReadOnly(dbPath));
  const dir = join(dirname(dbPath), "agents");
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return stores; // no per-agent databases: the single-store layout
  }
  for (const name of entries) {
    if (!name.endsWith(".db")) {
      continue;
    }
    try {
      stores.push(await openReadOnly(join(dir, name)));
    } catch (err) {
      log.warn("open agent database for journal read", "file", name, "err", errorMessage(err));
    }
  }
  return stores;
}

// readJournalEvents merges one id's journal rows from every store, deduped on
// seq and in seq order — the same merged read the daemon's router serves.
export function readJournalEvents(stores: Store[], id: string): SessionEvent[] | null {
  const seen = new Set<number>();
  let out: SessionEvent[] | null = null;
  for (const st of stores) {
    for (const e of st.sessionEventsByAgent(id) ?? []) {
      if (!seen.has(e.seq ?? 0)) {
        seen.add(e.seq ?? 0);
        (out ??= []).push(e);
      }
    }
  }
  if (out !== null) {
    out.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  }
  return out;
}

// journalAgents lists the distinct agent ids across every store's journal.
export function journalAgents(stores: Store[]): string[] {
  const seen = new Set<string>();
  for (const st of stores) {
    for (const a of st.sessionAgents() ?? []) {
      seen.add(a);
    }
  }
  return [...seen].sort();
}

// closeStores closes what openJournalStores opened.
export function closeStores(stores: Store[]): void {
  for (const st of stores) {
    try {
      st.close();
    } catch {
      // a read-only close failing must not fail the command
    }
  }
}
