import fs from "node:fs/promises";
import path from "node:path";
import { DBEntry, type DBFile } from "../backup/backup.js";
import { log } from "../util/logger.js";
import { provisionNewAgentDatabase, recordAgentVersionBestEffort } from "./agent_identity.js";
import { writeWorkspaceBaseline } from "./agent_workspace.js";
import { AgentStores, DefaultAgentID, type SessionIndexEntry } from "../memory/agent_stores.js";
import { AgentActive, type Agent as MemoryAgent, AgentPatch, AgentVersion } from "../memory/agents.js";
import type { BoardTask, BoardTaskPatch } from "../memory/board.js";
import type { Store as MemoryStore } from "../memory/db.js";
import type { SessionEvent } from "../memory/events.js";
import type { Goal } from "../memory/goals.js";
import type { HumanRequest } from "../memory/hitl.js";
import type { Job } from "../memory/jobs.js";
import type { SessionDeleteCounts, SessionSummary } from "../memory/sessions.js";
import { type KVEntry } from "../memory/kv.js";
import type { Skill } from "../memory/skills.js";
import type { UserNotification } from "../memory/user_notifications.js";
import type { Workflow } from "../workflow/workflow.js";

// agentStoreRouter routes the daemon's store surface over the per-agent layout
// (adr/agents-concept.md A4, adr/agent-db-consolidation.md §1/§3): cross-agent
// coordination state (processes, board, agent definitions, session index)
// lives in the registry db; each agent's own state — including its skills —
// lives in its own db, opened lazily by the manager
// (LRU-capped, Q35). The router implements queryBackend (plus the kv and
// conversation interfaces the handlers type-assert) by delegating to the right
// store per call: session-scoped calls route through the session index,
// daemon-wide reads fan out across every agent db and merge.
export class agentStoreRouter {
  mgr: AgentStores;
  // openStores caches already-open agent stores so the synchronous queryBackend
  // methods can route without awaiting an open; stores open lazily elsewhere
  // (storeForSession) and land here via noteOpen.
  openStores: Map<string, MemoryStore> = new Map();

  constructor(mgr: AgentStores) {
    this.mgr = mgr;
  }

  // noteOpen records an agent store as open (called from storeFor's lazy open).
  noteOpen(agentID: string, st: MemoryStore): void {
    this.openStores.set(agentID, st);
  }

  // eachOpenStore yields every agent store the manager or this router has
  // opened — the synchronous stand-in for Go's eachAgentStore, which opens
  // every agent db (the async opens cannot happen from a sync queryBackend
  // method, so a db nobody opened this boot is picked up once it is).
  private eachOpenStore(): Iterable<MemoryStore> {
    const seen = new Set<MemoryStore>();
    const out: MemoryStore[] = [];
    for (const st of this.mgr.openStoreMap().values()) {
      if (!seen.has(st as unknown as MemoryStore)) {
        seen.add(st as unknown as MemoryStore);
        out.push(st as unknown as MemoryStore);
      }
    }
    for (const st of this.openStores.values()) {
      if (!seen.has(st)) {
        seen.add(st);
        out.push(st);
      }
    }
    return out;
  }

  // registryStore exposes the registry store (daemon sets it for journaling).
  registryStore(): MemoryStore {
    return this.mgr.registry();
  }

  // agentStores exposes the manager (agent export reads the agent's db file).
  agentStores(): AgentStores {
    return this.mgr;
  }

  // storeFor routes one session id to its agent's store. Synchronous like the
  // Go original: the session index is read from the registry and the agent store
  // must already be open (the conversation-creation path opens it); otherwise
  // the registry is returned as the fallback for ids the index does not know.
  storeFor(sessionID: string): MemoryStore {
    const [agentID, ok] = this.mgr.registry().sessionIndexGet(sessionID);
    if (ok && agentID !== "") {
      const st = this.openStores.get(agentID);
      if (st !== undefined) {
        return st;
      }
      // Open it in the background for the next call; this call falls back.
      void this.mgr.storeForSession(sessionID).then(
        (st) => this.noteOpen(agentID, st),
        () => {},
      );
    }
    return this.mgr.registry();
  }

  // storeForAsync is the async variant for the queryBackend methods that are
  // async on the wire side (queueMessage, drainQueuedMessage, …).
  private async storeForAsync(sessionID: string): Promise<MemoryStore> {
    return this.mgr.storeForSession(sessionID);
  }

  // eachAgentStore opens every agent db on disk and calls fn on each (fan-out
  // reads; the LRU cap means stores reopen on demand afterwards).
  private async eachAgentStore(fn: (st: MemoryStore) => Promise<void> | void): Promise<void> {
    const ids = (await this.mgr.agentIDs()) ?? [];
    for (const id of ids) {
      const st = await this.mgr.agentStore(id);
      this.noteOpen(id, st);
      await fn(st);
    }
  }

  // --- skills: agent-scoped (adr/agent-db-consolidation.md §3) ---
  //
  // Each agent database holds its own skills: provisioned (built-ins, the
  // operator's [skills].user_dir files) on first open, owned (skill_write) by
  // the agent afterwards. The registry's rows are the pre-agents legacy copy
  // — still seeded at boot as the operator catalog's fallback, but no longer
  // the home of anything a session reads or writes.

  skillList(): Skill[] {
    const seen = new Set<string>();
    const out: Skill[] = [];
    for (const st of this.eachOpenStore()) {
      for (const sk of st.skillList() ?? []) {
        if (!seen.has(sk.name)) {
          seen.add(sk.name);
          out.push(sk);
        }
      }
    }
    for (const sk of this.mgr.registry().skillList() ?? []) {
      if (!seen.has(sk.name)) {
        seen.add(sk.name);
        out.push(sk);
      }
    }
    out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return out;
  }
  skillGet(n: string): [Skill, boolean] {
    for (const st of this.eachOpenStore()) {
      const [sk, found] = st.skillGet(n);
      if (found) {
        return [sk, true];
      }
    }
    return this.mgr.registry().skillGet(n);
  }
  // Operator writes (the Builder's skill_create/skill_modify verbs) provision
  // the default agent's database — the home of root sessions and of the
  // daemon-wide operator surface. Per-agent assignment is the Builder grants
  // view's surface (§2d) and lands with it.
  skillUpsert(sk: Skill): void {
    this.operatorSkillStore().skillUpsert(sk);
  }
  skillDelete(n: string): void {
    this.operatorSkillStore().skillDelete(n);
  }
  // operatorSkillStore is the default agent's store when open (assemble opens
  // it at boot), else the registry — the pre-agents home of operator writes.
  private operatorSkillStore(): MemoryStore {
    const st = this.openStores.get(DefaultAgentID) ?? this.mgr.openStoreMap().get(DefaultAgentID);
    return st ?? this.mgr.registry();
  }

  // kvWriter is the store's key-value write; operator memory_set/memory_delete
  // land in the registry db, which daemon-wide reads consult first.
  set(key: string, value: string): void {
    this.mgr.registry().set(key, value);
  }
  delete(key: string): void {
    this.mgr.registry().delete(key);
  }
  // --- boards: agent-owned (adr/agent-db-consolidation.md §6) ---
  //
  // A board and its tasks live in the owning agent's database; there is no
  // daemon-wide board. The operator surface addresses a board by agent id
  // (the default agent's when unnamed); id-based reads and mutations resolve
  // across the open agent stores, with the registry's pre-agents rows as the
  // legacy fallback.

  // boardTaskCreate posts to the default agent's board — the operator surface's
  // unnamed target. Its database is opened at boot, so this stays synchronous.
  boardTaskCreate(title: string, spec: string, postedBy: string, source: string, role: string, priority: number, depth: number): BoardTask {
    return this.operatorBoardStore().boardTaskCreate(title, spec, postedBy, source, role, priority, depth);
  }
  // boardTaskCreateFor posts to a named agent's board, opening its database if
  // it is not open yet (§6: the operator posts to a named agent's board).
  async boardTaskCreateFor(
    agentID: string,
    title: string,
    spec: string,
    postedBy: string,
    source: string,
    role: string,
    priority: number,
    depth: number,
  ): Promise<BoardTask> {
    const st = await this.mgr.agentStore(agentID);
    this.noteOpen(agentID, st);
    return st.boardTaskCreate(title, spec, postedBy, source, role, priority, depth);
  }
  // operatorBoardStore is the default agent's board when its database is open
  // (assemble opens it at boot), else the registry's legacy rows.
  private operatorBoardStore(): MemoryStore {
    const st = this.openStores.get(DefaultAgentID) ?? this.mgr.openStoreMap().get(DefaultAgentID);
    return st ?? this.mgr.registry();
  }
  boardTaskList(s: string, l: number, o: number): BoardTask[] | null {
    const out: BoardTask[] = [];
    for (const st of this.eachOpenStore()) {
      out.push(...(st.boardTaskList(s, l, o) ?? []));
    }
    out.push(...(this.mgr.registry().boardTaskList(s, l, o) ?? []));
    // Newest first, like the store's own rowid DESC — created_at is the
    // comparable key across databases.
    out.sort((a, b) => (a.created_at > b.created_at ? -1 : a.created_at < b.created_at ? 1 : 0));
    if (l > 0) {
      return out.slice(o, o + l);
    }
    return out;
  }
  boardTaskGet(id: string): [BoardTask, boolean] {
    for (const st of this.eachOpenStore()) {
      const [t, ok] = st.boardTaskGet(id);
      if (ok) {
        return [t, true];
      }
    }
    return this.mgr.registry().boardTaskGet(id);
  }
  boardTaskUpdate(id: string, p: BoardTaskPatch): [BoardTask, boolean] {
    for (const st of this.eachOpenStore()) {
      const [t, ok] = st.boardTaskGet(id);
      if (ok) {
        return st.boardTaskUpdate(id, p);
      }
    }
    return this.mgr.registry().boardTaskUpdate(id, p);
  }
  boardTaskDelete(id: string): boolean {
    for (const st of this.eachOpenStore()) {
      const [, ok] = st.boardTaskGet(id);
      if (ok) {
        return st.boardTaskDelete(id);
      }
    }
    return this.mgr.registry().boardTaskDelete(id);
  }
  agentList(): MemoryAgent[] | null {
    return this.mgr.registry().agentList();
  }
  agentGet(id: string): [MemoryAgent | null, boolean] {
    return this.mgr.registry().agentGet(id);
  }
  agentCreate(n: string, ro: string, sk: string, sm: string, re: string, ctx: string): MemoryAgent {
    const a = this.mgr.registry().agentCreate(n, ro, sk, sm, re, ctx);
    provisionNewAgentDatabase(this.mgr, a.id, a.version);
    // A native agent's workspace baseline (§4: shared by default); a staged
    // import gets none (§8: the operator grants what they choose).
    if (a.status === AgentActive) {
      writeWorkspaceBaseline(this.mgr.registry(), a.id);
    }
    return a;
  }
  agentCreateWithStatus(n: string, ro: string, sk: string, sm: string, re: string, ctx: string, st: string): MemoryAgent {
    const a = this.mgr.registry().agentCreateWithStatus(n, ro, sk, sm, re, ctx, st);
    provisionNewAgentDatabase(this.mgr, a.id, a.version);
    if (a.status === AgentActive) {
      writeWorkspaceBaseline(this.mgr.registry(), a.id);
    }
    return a;
  }
  agentUpdate(id: string, p: AgentPatch): [MemoryAgent | null, boolean] {
    const [a, ok] = this.mgr.registry().agentUpdate(id, p);
    if (ok && a !== null) {
      recordAgentVersionBestEffort(this.mgr, a.id, a.version);
    }
    return [a, ok];
  }
  agentDelete(id: string): boolean {
    const ok = this.mgr.registry().agentDelete(id);
    if (ok) {
      // Deleting an agent is deleting its file (§1) — unless sessions still
      // run from it: their history stays until they are gone too.
      const sessions = this.mgr.registry().sessionIndexList() ?? [];
      const live = sessions.some((e) => e.agentID === id);
      if (live) {
        log.warn("agent database kept: sessions still reference it", "agent", id);
      } else {
        void this.mgr.removeAgentDB(id).catch((err: unknown) => {
          log.warn("remove agent database", "agent", id, "err", err);
        });
      }
    }
    return ok;
  }
  // An agent's version history lives in its own database (§1), so it travels
  // with an export; the registry's copy is the transition fallback for a
  // store that is not open.
  agentVersions(id: string): AgentVersion[] | null {
    const st = this.openStores.get(id) ?? this.mgr.openStoreMap().get(id);
    if (st !== undefined) {
      const vs = (st as MemoryStore).agentVersions(id);
      if (vs !== null && vs.length > 0) {
        return vs;
      }
    }
    return this.mgr.registry().agentVersions(id);
  }
  agentApprove(id: string): [MemoryAgent | null, boolean] {
    return this.mgr.registry().agentApprove(id);
  }
  eventCursorGet(sub: string): number {
    return this.mgr.registry().eventCursorGet(sub);
  }
  eventCursorSet(sub: string, seq: number): void {
    this.mgr.registry().eventCursorSet(sub, seq);
  }

  // --- session-scoped: route through the session index ---

  // Workflows are registry-scoped: their writes journal state events, and the
  // journal is registry-global.
  workflowList(agentID: string): Workflow[] {
    return this.mgr.registry().workflowList(agentID);
  }
  workflowCancel(id: string): number {
    return this.mgr.registry().workflowCancel(id);
  }
  workflowFail(id: string, all: boolean): number {
    return this.mgr.registry().workflowFail(id, all);
  }

  // SessionEventsByAgent reads the registry journal: session_events stay
  // daemon-wide there (single seq cursor, R-PROTO.15), not in agent dbs.
  sessionEventsByAgent(agentID: string): SessionEvent[] | null {
    return this.mgr.registry().sessionEventsByAgent(agentID);
  }
  sessionGet(id: string): [SessionSummary | null, boolean] {
    return this.storeFor(id).sessionGet(id);
  }
  sessionDelete(id: string): SessionDeleteCounts {
    const st = this.storeFor(id);
    const counts = st.sessionDelete(id);
    // The registry holds the journal and the coordination tables: clear the
    // session's rows there too, and merge the counts.
    const reg = this.mgr.registry();
    const regCounts = reg.sessionDelete(id);
    counts.conversations += regCounts.conversations;
    counts.events += regCounts.events;
    counts.notifications += regCounts.notifications;
    counts.user_notifications += regCounts.user_notifications;
    counts.related += regCounts.related;
    counts.human_requests += regCounts.human_requests;
    counts.interactive += regCounts.interactive;
    counts.tool_state += regCounts.tool_state;
    counts.jobs += regCounts.jobs;
    reg.sessionIndexDelete(id);
    return counts;
  }
  async queueMessage(agentID: string, message: string): Promise<void> {
    const st = await this.storeForAsync(agentID);
    return st.queueMessage(agentID, message);
  }
  unconsumedMessagesCount(agentID: string): number {
    return this.storeFor(agentID).unconsumedMessagesCount(agentID);
  }
  async drainQueuedMessage(agentID: string): Promise<string> {
    const st = await this.storeForAsync(agentID);
    return st.drainQueuedMessage(agentID);
  }
  // Goals are daemon-wide (registry), like processes and board_tasks: their
  // writes journal state events (goal_created/…), and the wire journal follow
  // carries a single seq cursor that only one db can honour.
  goalGet(id: string): Goal | null {
    return this.mgr.registry().goalGet(id);
  }
  goalCreate(id: string, desc: string, parentID: string, parentType: string): void {
    this.mgr.registry().goalCreate(id, desc, parentID, parentType);
  }
  goalDelete(id: string): string[] | null {
    return this.mgr.registry().goalDelete(id);
  }
  goalUpdateStatus(id: string, status: string): void {
    this.mgr.registry().goalUpdateStatus(id, status);
  }

  userNotificationMarkSeen(id: string): void {
    this.mgr.registry().userNotificationMarkSeen(id);
  }

  // --- daemon-wide reads: fan out and merge ---

  goalList(): Goal[] | null {
    return this.mgr.registry().goalList();
  }

  sessionList(): SessionSummary[] | null {
    // sessionList is synchronous on the queryBackend interface; the index is
    // registry-scoped, and each session's summary is read from its agent store
    // when open, else rebuilt from the index entry alone.
    const index = this.mgr.registry().sessionIndexList() ?? [];
    const out: SessionSummary[] = [];
    for (const e of index as SessionIndexEntry[]) {
      const st = this.openStores.get(e.agentID) ?? this.mgr.openStoreMap().get(e.agentID);
      let sum: SessionSummary | null = null;
      let ok = false;
      if (st !== undefined) {
        [sum, ok] = (st as MemoryStore).sessionGet(e.id);
      }
      if (!ok || sum === null) {
        // Index row without a conversation row (already deleted): keep the
        // index entry's own fields so the roster still lists it.
        sum = { id: e.id, status: e.status, created_at: e.createdAt, updated_at: e.updatedAt, age_seconds: 0 };
      }
      // The journal and the goals/processes that guard a session live in the
      // registry, so the event count and the protected flag come from there.
      const reg = this.mgr.registry();
      const evs = reg.sessionEventsByAgent(e.id);
      if (evs !== null) {
        sum.events = evs.length;
      }
      let prot = false;
      const g = reg.goalGet(e.id);
      if (g !== null && g.status === "active") {
        prot = true;
      }
      const procs = reg.processesOfSession(e.id);
      if (procs !== null && procs.length > 0) {
        prot = true;
      }
      sum.protected = prot;
      out.push(sum);
    }
    return out;
  }

  async sessionsReapableAll(maxAgeMs: number): Promise<SessionSummary[] | null> {
    const out: SessionSummary[] = [];
    await this.eachAgentStore((st) => {
      const s = st.sessionsReapable(maxAgeMs) ?? [];
      out.push(...s);
    });
    const s = this.mgr.registry().sessionsReapable(maxAgeMs) ?? [];
    out.push(...s);
    return out;
  }
  sessionsReapable(maxAgeMs: number): SessionSummary[] | null {
    // queryBackend's sessionsReapable is synchronous; agent stores that are not
    // open yet are skipped here and picked up once open (the reaper runs daily).
    const out: SessionSummary[] = [];
    for (const st of this.eachOpenStore()) {
      out.push(...(st.sessionsReapable(maxAgeMs) ?? []));
    }
    out.push(...(this.mgr.registry().sessionsReapable(maxAgeMs) ?? []));
    return out;
  }

  // SessionEventsAfter reads the registry journal only: the follow cursor is one
  // daemon-wide seq, which per-db sequences cannot honour.
  sessionEventsAfter(afterSeq: number, limit: number): SessionEvent[] | null {
    return this.mgr.registry().sessionEventsAfter(afterSeq, limit);
  }

  sessionEventsBounds(): [number, number] {
    return this.mgr.registry().sessionEventsBounds();
  }

  // UserNotificationList reads the registry: notification writes journal state
  // events, and the journal is registry-global.
  userNotificationList(unseenOnly: boolean): UserNotification[] | null {
    return this.mgr.registry().userNotificationList(unseenOnly);
  }

  // HumanRequestListPending reads the registry (HITL writes journal state events).
  humanRequestListPending(): HumanRequest[] {
    return this.mgr.registry().humanRequestListPending();
  }

  jobsRunning(): Job[] | null {
    // Synchronous variant: only already-open agent stores fan out.
    const out: Job[] = [];
    for (const st of this.eachOpenStore()) {
      out.push(...(st.jobsRunning() ?? []));
    }
    out.push(...(this.mgr.registry().jobsRunning() ?? []));
    return out;
  }

  // --- kv (per-agent now; daemon-wide reads merge) ---

  kvGetString(key: string): string {
    const [v, ok] = this.get(key);
    if (!ok) {
      return "";
    }
    return v;
  }

  kvEntries(): KVEntry[] | null {
    const out: KVEntry[] = [];
    for (const st of this.eachOpenStore()) {
      out.push(...(st.kvEntries() ?? []));
    }
    out.push(...(this.mgr.registry().kvEntries() ?? []));
    return out;
  }

  get(key: string): [string, boolean] {
    const reg = this.mgr.registry();
    const [v, ok] = reg.get(key);
    if (ok) {
      return [v, true];
    }
    for (const st of this.eachOpenStore()) {
      const [v2, ok2] = st.get(key);
      if (ok2) {
        return [v2, true];
      }
    }
    return ["", false];
  }

  // --- conversation creation (session index first, then the row in that store) ---

  async conversationCreate(id: string): Promise<void> {
    const st = await this.storeForAsync(id);
    st.conversationCreate(id);
  }

  // ConversationSetAgent points a session at a stored agent: the session index
  // moves, and the conversation row's agent_id is updated in the session's store.
  async conversationSetAgent(id: string, agentID: string): Promise<void> {
    this.mgr.registry().sessionIndexSet(id, agentID, "active");
    const st = await this.mgr.storeForSession(id);
    st.conversationSetAgent(id, agentID);
  }

  // sessionIndexSet records a session's agent in the registry index (called when
  // a conversation is created).
  sessionIndexSet(id: string, agentID: string): void {
    this.mgr.registry().sessionIndexSet(id, agentID, "active");
  }

  // --- backup: every db, each VACUUM INTO its own file (Q33) ---

  // backupDBs snapshots the registry db and every agent db into dir, returning
  // the archive entries (name → path). Each file comes from VACUUM INTO, so each
  // is consistent by construction; the set is not cross-db transactional.
  async backupDBs(dir: string): Promise<DBFile[]> {
    const out: DBFile[] = [];
    const regPath = path.join(dir, DBEntry);
    await this.mgr.registry().backupTo(regPath);
    out.push({ name: DBEntry, path: regPath });
    const ids = (await this.mgr.agentIDs()) ?? [];
    for (const id of ids) {
      const st = await this.mgr.agentStore(id);
      const name = "agents/" + id + ".db";
      const p = path.join(dir, name);
      await fs.mkdir(path.dirname(p), { recursive: true });
      await st.backupTo(p);
      out.push({ name, path: p });
    }
    return out;
  }

  // backupTo keeps the queryBackend signature: a single-file snapshot of the
  // registry db (the full multi-db snapshot is backupDBs, used by writeBackup).
  backupTo(p: string): Promise<string> {
    return this.mgr.registry().backupTo(p);
  }
}

export function newAgentStoreRouter(mgr: AgentStores): agentStoreRouter {
  return new agentStoreRouter(mgr);
}
