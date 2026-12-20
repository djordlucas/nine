// Port of internal/runtime/store.go.
import { Mutex } from "../util/mutex.js";
import type { Store } from "../memory/db.js";
import { log } from "./log.js"; // sibling port of runtime/log.go (package-level slog.With("package", "runtime"))
import { newUUID, type CheckpointStore, type NotifStore } from "./daemon.js";

// NewStores returns checkpoint and notification stores backed by store,
// plus a notifAdd function that enqueues a notification for an agent.
export function newStores(store: Store | null): [ckpt: CheckpointStore, notif: NotifStore, notifAdd: (agentID: string, text: string) => Promise<void>] {
  log.debug("NewStores creating stores");
  const cs = new SQLCheckpointStore(store);
  const ns = new SQLNotifStore(store);
  return [cs, ns, (agentID, text) => ns.add(agentID, text)];
}

// InMemoryCheckpointStore is an in-memory CheckpointStore. Safe for concurrent use.
export class InMemoryCheckpointStore implements CheckpointStore {
  private readonly mu = new Mutex();
  private data: Record<string, Uint8Array> = {};

  save(agentID: string, data: Uint8Array): Error | null {
    const cp = data.slice(); // Go: copy so later mutation of the caller's slice doesn't leak in
    // Go locks around the write; a synchronous record assignment is atomic in JS.
    this.data[agentID] = cp;
    return null;
  }

  load(agentID: string): [Uint8Array | null, boolean] {
    const d = this.data[agentID];
    if (d === undefined) {
      return [null, false];
    }
    return [d.slice(), true];
  }

  delete(agentID: string): Error | null {
    delete this.data[agentID];
    return null;
  }
}

// NewInMemoryCheckpointStore returns an empty InMemoryCheckpointStore.
export function newInMemoryCheckpointStore(): InMemoryCheckpointStore {
  return new InMemoryCheckpointStore();
}

// InMemoryNotifStore is an in-memory NotifStore. Safe for concurrent use.
export class InMemoryNotifStore implements NotifStore {
  private readonly mu = new Mutex();
  private notifs: Record<string, string[]> = {};

  // Add queues a notification for delivery on the agent's next turn.
  async add(agentID: string, text: string): Promise<void> {
    await this.mu.withLock(() => {
      (this.notifs[agentID] ??= []).push(text);
    });
  }

  // Fetch returns and clears all pending notifications for the agent.
  async fetch(agentID: string): Promise<string[]> {
    return this.mu.withLock(() => {
      const ns = this.notifs[agentID] ?? null;
      delete this.notifs[agentID];
      return ns ?? [];
    });
  }
}

// NewInMemoryNotifStore returns an empty InMemoryNotifStore.
export function newInMemoryNotifStore(): InMemoryNotifStore {
  return new InMemoryNotifStore();
}

// ---- Postgres-backed stores (the store is SQLite in nine; the Go name stuck) ----

// SQLCheckpointStore persists conversation state in the memory store's
// conversations table, enabling resume across daemon restarts.
export class SQLCheckpointStore implements CheckpointStore {
  // resolve, when set, routes a session's rows to its agent's own db
  // (adr/agents-concept.md A4, Q31); the registry stays the fallback.
  // Null keeps the single-store layout.
  resolve: ((id: string) => Store | null) | null = null;

  constructor(private store: Store | null) {}

  // forStore returns the store id's rows live in.
  private forStore(id: string): Store {
    if (this.resolve !== null) {
      const st = this.resolve(id);
      if (st !== null) {
        return st;
      }
    }
    if (this.store === null) throw new Error("SQLCheckpointStore: no store configured");
    return this.store;
  }

  save(agentID: string, data: Uint8Array): Error | null {
    log.debug("SQLCheckpointStore.Save", "agentID", agentID, "data_len", data.length);
    try {
      this.forStore(agentID).conversationSave(agentID, data);
      return null;
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  load(agentID: string): [Uint8Array | null, boolean] {
    log.debug("SQLCheckpointStore.Load", "agentID", agentID);
    return this.forStore(agentID).conversationLoad(agentID); // throws on store failure
  }

  delete(agentID: string): Error | null {
    log.debug("SQLCheckpointStore.Delete", "agentID", agentID);
    try {
      this.forStore(agentID).conversationDelete(agentID);
      return null;
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  // NameSave keeps a conversation's display name where its agent db's kv holds
  // it, so the session roster (which reads the session's own store) finds it.
  nameSave(id: string, name: string): Error | null {
    try {
      this.forStore(id).conversationNameSave(id, name);
      return null;
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  // NameLoad reads a conversation's display name from its agent db's kv.
  nameLoad(id: string): string {
    return this.forStore(id).conversationNameLoad(id);
  }
}

// SQLNotifStore persists notifications in the memory store's
// notifications table.
export class SQLNotifStore implements NotifStore {
  // resolve, when set, routes a session's notifications to its agent's own
  // db (adr/agents-concept.md Q5); the registry stays the fallback.
  resolve: ((id: string) => Store | null) | null = null;

  constructor(private store: Store | null) {}

  // forStore routes a session's notifications to its agent db (Q5); null
  // resolve keeps the single-store layout.
  private forStore(id: string): Store {
    if (this.resolve !== null) {
      const st = this.resolve(id);
      if (st !== null) {
        return st;
      }
    }
    if (this.store === null) throw new Error("SQLNotifStore: no store configured");
    return this.store;
  }

  // Add enqueues a notification for the given agent. Best-effort like Go's
  // //nolint:errcheck: a failed enqueue is dropped, not raised.
  async add(agentID: string, text: string): Promise<void> {
    log.debug("SQLNotifStore.Add", "agentID", agentID, "text", text);
    try {
      this.forStore(agentID).notificationCreate(newUUID(), agentID, text, false);
    } catch {
      // best-effort, as Go's nolint:errcheck
    }
  }

  async fetch(agentID: string): Promise<string[]> {
    log.debug("SQLNotifStore.Fetch", "agentID", agentID);
    const st = this.forStore(agentID);
    let ns;
    try {
      ns = st.notificationListPending(agentID);
    } catch (err) {
      log.warn("SQLNotifStore.Fetch NotificationListPending failed", "agentID", agentID, "err", err);
      throw err;
    }
    const msgs: string[] = [];
    for (const n of ns ?? []) {
      msgs.push(n.message);
      try {
        this.store?.notificationMarkDelivered(n.id); // Go: s.store.NotificationMarkDelivered (registry) — nolint:errcheck
      } catch {
        // best-effort, as Go's nolint:errcheck
      }
    }
    log.debug("SQLNotifStore.Fetch found notifications", "agentID", agentID, "count", msgs.length);
    return msgs;
  }
}
