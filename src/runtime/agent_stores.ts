import fs from "node:fs/promises";
import path from "node:path";
import { DBEntry, type DBFile } from "../backup/backup.js";
import { log } from "../util/logger.js";
import { provisionNewAgentDatabase, recordAgentVersionBestEffort } from "./agent_identity.js";
import { writeWorkspaceBaseline } from "./agent_workspace.js";
import { provisionStockLoopForAgent } from "./loop_blob.js";
import { AgentStores, DefaultAgentID, type SessionIndexEntry } from "../memory/agent_stores.js";
import { AgentActive, type Agent as MemoryAgent, AgentPatch, AgentVersion } from "../memory/agents.js";
import type { BoardTask, BoardTaskPatch } from "../memory/board.js";
import type { Store as MemoryStore } from "../memory/db.js";
import type { Process } from "../memory/processes.js";
import type { SessionEvent } from "../memory/events.js";
import type { Goal } from "../memory/goals.js";
import type { GeneratedTool } from "../memory/tools.js";
import type { HumanRequest } from "../memory/hitl.js";
import type { Job } from "../memory/jobs.js";
import type { SessionDeleteCounts, SessionSummary } from "../memory/sessions.js";
import { type KVEntry } from "../memory/kv.js";
import type { Skill } from "../memory/skills.js";
import type { UserNotification } from "../memory/user_notifications.js";
import type { Workflow } from "../workflow/workflow.js";

// agentStoreRouter routes the daemon's store surface over the per-agent layout
// (adr/agents-concept.md A4, adr/agent-db-consolidation.md §1/§3): the registry
// holds the agent definitions, the session index and the cross-agent journal;
// each agent's own state — its skills, its board, its processes and goals —
// lives in its own db, opened lazily by the manager
// (LRU-capped, Q35). The router implements queryBackend (plus the kv and
// conversation interfaces the handlers type-assert) by delegating to the right
// store per call: session-scoped calls route through the session index,
// daemon-wide reads fan out across every agent db and merge. Processes and
// goals are agent-owned too (§1): the registry holds the agent definitions,
// the session index, the journal and the legacy pre-agents copy.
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

  // openAgentStore opens the agent's database and records it as open, so a
  // synchronous storeFor right after resolves to the agent's store instead of
  // falling back to the registry. The conversation-creation path calls this
  // (after writing the session index) before building the worker, whose loop
  // binds its memory store at build time — without it the session's writes
  // (skills, memory, journal) would land in the registry's nine.db.
  async openAgentStore(agentID: string): Promise<MemoryStore> {
    const st = await this.mgr.agentStore(agentID);
    this.noteOpen(agentID, st);
    return st;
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
      return this.mgr.registry();
    }
    // A process's live session (a config-declared watcher's session id is its
    // process id) is not in the session index: route it by the process row's
    // owner, so its board, memory and journal resolve to the owning agent's
    // database (§1/§6) instead of falling through to the registry.
    const procs = this.processesOfSession(sessionID) ?? [];
    const p = procs[0];
    if (p !== undefined) {
      const owner = this.processOwnerAgent(p);
      const st = this.openStores.get(owner) ?? this.mgr.openStoreMap().get(owner);
      if (st !== undefined) {
        return st;
      }
      return this.ownerStore(owner);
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
  // --- processes: agent-owned (adr/agent-db-consolidation.md §1) ---
  //
  // Jobs, processes and cron schedules are agent-owned: each agent holds and
  // fires its own schedules in its database when its store is open, and the
  // daemon's role is to wake the agent when one is due. A process belongs to
  // the agent its session runs from (the session index decides); a process
  // bound to a goal belongs to the agent that holds the goal; a process with
  // neither — a config-declared watcher, a self-reflection run — belongs to
  // the default agent, the home of daemon-spawned sessions (Q28). The
  // registry's rows are the pre-agents legacy copy: reads merge them in until
  // the boot migration carries them off.

  // processStores is every store process rows may live in: the open agent
  // stores, then the registry (the legacy copy).
  private processStores(): MemoryStore[] {
    const out: MemoryStore[] = [];
    for (const st of this.eachOpenStore()) {
      out.push(st);
    }
    out.push(this.mgr.registry());
    return out;
  }

  // processOwnerAgent names the agent whose database owns p.
  processOwnerAgent(p: Process): string {
    const sessionID = p.session_id ?? "";
    if (sessionID !== "") {
      const [agentID, ok] = this.mgr.registry().sessionIndexGet(sessionID);
      if (ok && agentID !== "") {
        return agentID;
      }
    }
    const goalID = p.goal_id ?? "";
    if (goalID !== "") {
      for (const st of this.eachOpenStore()) {
        if (st.goalGet(goalID) !== null) {
          return this.agentIDOfStore(st);
        }
      }
    }
    return DefaultAgentID;
  }

  // agentIDOfStore is the roster id whose open store this is, or the default
  // agent for one this router cannot attribute (the registry is never passed
  // here; callers route it themselves).
  private agentIDOfStore(st: MemoryStore): string {
    for (const [id, open] of this.openStores) {
      if (open === st) {
        return id;
      }
    }
    for (const [id, open] of this.mgr.openStoreMap()) {
      if (open === st) {
        return id;
      }
    }
    return DefaultAgentID;
  }

  // ownerStore returns the store a process owned by agentID lives in, when it
  // is open; the registry when it is not (the legacy fallback).
  private ownerStore(agentID: string): MemoryStore {
    const st = this.openStores.get(agentID) ?? this.mgr.openStoreMap().get(agentID);
    return st ?? this.mgr.registry();
  }

  // storeOfProcess finds the store holding the row id, for an update routed by
  // id; the registry is the last place looked.
  private storeOfProcess(id: string): [MemoryStore, Process] | null {
    for (const st of this.processStores()) {
      const [p, ok] = st.processGet(id);
      if (ok) {
        return [st, p];
      }
    }
    return null;
  }

  processGet(id: string): [Process, boolean] {
    const hit = this.storeOfProcess(id);
    if (hit !== null) {
      return [hit[1], true];
    }
    return [{ id: "", tool: "", state: "", mode: "", owner: false }, false];
  }

  processUpsertDefinition(p: Process): void {
    // A row that already exists keeps its database, wherever that is; a new
    // row lands in its owner's.
    const hit = this.storeOfProcess(p.id);
    const st = hit !== null ? hit[0] : this.ownerStore(this.processOwnerAgent(p));
    st.processUpsertDefinition(p);
  }

  private updateById<T>(id: string, op: (st: MemoryStore) => T, missing: T): T {
    const hit = this.storeOfProcess(id);
    if (hit === null) {
      return missing;
    }
    return op(hit[0]);
  }

  processSetState(id: string, state: string): boolean {
    return this.updateById(id, (st) => st.processSetState(id, state), false);
  }
  processStop(id: string, by: string): boolean {
    return this.updateById(id, (st) => st.processStop(id, by), false);
  }
  processDelete(id: string): void {
    this.updateById(id, (st) => st.processDelete(id), undefined);
  }
  processSetNextAt(id: string, nextAt: Date): void {
    this.updateById(id, (st) => st.processSetNextAt(id, nextAt), undefined);
  }
  processRecovered(id: string): void {
    this.updateById(id, (st) => st.processRecovered(id), undefined);
  }
  processAdvance(id: string, cursor: string, nextAt: Date): boolean {
    return this.updateById(id, (st) => st.processAdvance(id, cursor, nextAt), false);
  }
  processCompleteCycle(id: string, nextAt: Date): boolean {
    return this.updateById(id, (st) => st.processCompleteCycle(id, nextAt), false);
  }
  processFail(id: string, errMsg: string, nextAt: Date, state: string): boolean {
    return this.updateById(id, (st) => st.processFail(id, errMsg, nextAt, state), false);
  }
  processUsageAdd(id: string, tokens: number): void {
    this.updateById(id, (st) => st.processUsageAdd(id, tokens), undefined);
  }
  processUsageReset(id: string): void {
    this.updateById(id, (st) => st.processUsageReset(id), undefined);
  }

  private mergeProcesses(read: (st: MemoryStore) => Process[] | null): Process[] | null {
    let out: Process[] | null = null;
    for (const st of this.processStores()) {
      let rows: Process[] | null;
      try {
        rows = read(st);
      } catch (err) {
        log.warn("process read across agent stores", "err", err);
        continue;
      }
      for (const p of rows ?? []) {
        (out ??= []).push(p);
      }
    }
    if (out !== null) {
      out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    return out;
  }

  processList(): Process[] | null {
    return this.mergeProcesses((st) => st.processList());
  }
  processesDue(): Process[] | null {
    return this.mergeProcesses((st) => st.processesDue());
  }
  processesLive(): Process[] | null {
    return this.mergeProcesses((st) => st.processesLive());
  }
  processesStoppedBy(by: string): Process[] | null {
    return this.mergeProcesses((st) => st.processesStoppedBy(by));
  }
  processesOfSession(sessionID: string): Process[] | null {
    return this.mergeProcesses((st) => st.processesOfSession(sessionID));
  }
  processesRunning(): number {
    let n = 0;
    for (const st of this.processStores()) {
      n += st.processesRunning();
    }
    return n;
  }
  generatedToolGet(name: string): [GeneratedTool, boolean] {
    return this.mgr.registry().generatedToolGet(name);
  }
  // Operator notifications stay in the registry (§6a): they are addressed to
  // the operator, not the agent.
  userNotificationCreate(id: string, agentID: string, message: string): void {
    this.mgr.registry().userNotificationCreate(id, agentID, message);
  }
  // --- journal: split by origin (adr/agent-db-consolidation.md §6a) ---
  //
  // Agent events — session journals, process and board transitions — are
  // stored in the agent's own database; daemon events (operator
  // notifications, daemon lifecycle) stay in the registry. Seqs are
  // assigned daemon-wide from the registry (memory/events.ts), so the
  // merged journal — journal_follow, the subscribers, trace and replay —
  // keeps the single seq order the wire's cursor requires (R-PROTO.15).

  // journalStoreOf resolves the store one id's events belong in: a process
  // id to the store holding its row, a session to its agent's database, a
  // goal to the store that holds it — else the registry, the home of daemon
  // events. A session whose agent store is not open lands in the registry
  // this write (visible to every merged read) and its store is opened for
  // the next one.
  private journalStoreOf(id: string): MemoryStore {
    const proc = this.storeOfProcess(id);
    if (proc !== null) {
      return proc[0];
    }
    const [agentID, ok] = this.mgr.registry().sessionIndexGet(id);
    if (ok && agentID !== "") {
      const st = this.openStores.get(agentID) ?? this.mgr.openStoreMap().get(agentID);
      if (st !== undefined) {
        return st;
      }
      void this.mgr.agentStore(agentID).then(
        (opened) => this.noteOpen(agentID, opened),
        () => {},
      );
      return this.mgr.registry();
    }
    for (const st of this.eachOpenStore()) {
      if (st.goalGet(id) !== null) {
        return st;
      }
    }
    return this.mgr.registry();
  }

  // journalStores is where one id's events may be read from: its home store
  // and the registry (the transition-period fallback), home store first.
  private journalStores(id: string): MemoryStore[] {
    const home = this.journalStoreOf(id);
    const reg = this.mgr.registry();
    if (home === reg) {
      return [reg];
    }
    return [home, reg];
  }

  // allJournalStores is every store journal rows may live in: the open agent
  // stores and the registry.
  private allJournalStores(): MemoryStore[] {
    return this.processStores();
  }

  sessionEventsAppend(evs: SessionEvent[]): void {
    if (evs.length === 0) {
      return;
    }
    const groups = new Map<MemoryStore, SessionEvent[]>();
    for (const ev of evs) {
      const st = this.journalStoreOf(ev.agent_id);
      const batch = groups.get(st);
      if (batch === undefined) {
        groups.set(st, [ev]);
      } else {
        batch.push(ev);
      }
    }
    for (const [st, batch] of groups) {
      st.sessionEventsAppend(batch);
    }
  }
  // A daemon-wide read merges every store's rows on the shared seq order.
  sessionEventsAfter(afterSeq: number, limit: number): SessionEvent[] | null {
    let out: SessionEvent[] | null = null;
    for (const st of this.allJournalStores()) {
      for (const e of st.sessionEventsAfter(afterSeq, limit) ?? []) {
        (out ??= []).push(e);
      }
    }
    if (out === null) {
      return null;
    }
    out.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    const seen = new Set<number>();
    out = out.filter((e) => {
      const k = e.seq ?? 0;
      if (seen.has(k)) {
        return false;
      }
      seen.add(k);
      return true;
    });
    if (limit > 0 && out.length > limit) {
      out = out.slice(0, limit);
    }
    return out;
  }
  sessionEventsBounds(): [number, number] {
    let oldest = 0;
    let latest = 0;
    for (const st of this.allJournalStores()) {
      const [o, l] = st.sessionEventsBounds();
      if (o > 0 && (oldest === 0 || o < oldest)) {
        oldest = o;
      }
      if (l > latest) {
        latest = l;
      }
    }
    return [oldest, latest];
  }
  sessionEventsScrub(keepTurns: number, maxAgeMs: number): number {
    let n = 0;
    for (const st of this.allJournalStores()) {
      n += st.sessionEventsScrub(keepTurns, maxAgeMs);
    }
    return n;
  }
  lastEventSeq(agentID: string): number {
    let seq = 0;
    for (const st of this.journalStores(agentID)) {
      const s = st.lastEventSeq(agentID);
      if (s > seq) {
        seq = s;
      }
    }
    return seq;
  }
  latestTurnResult(agentID: string): string {
    for (const st of this.journalStores(agentID)) {
      const r = st.latestTurnResult(agentID);
      if (r !== "") {
        return r;
      }
    }
    return "";
  }
  sessionAgents(): string[] | null {
    const seen = new Set<string>();
    let out: string[] | null = null;
    for (const st of this.allJournalStores()) {
      for (const a of st.sessionAgents() ?? []) {
        if (!seen.has(a)) {
          seen.add(a);
          (out ??= []).push(a);
        }
      }
    }
    if (out !== null) {
      out.sort();
    }
    return out;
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
      // §2: a new agent on a build with a bundled module gets the stock loop.
      void provisionStockLoopForAgent(this.mgr, a.id).catch((err: unknown) => {
        log.warn("provision stock loop", "agent", a.id, "err", err);
      });
    }
    return a;
  }
  agentCreateWithStatus(n: string, ro: string, sk: string, sm: string, re: string, ctx: string, st: string): MemoryAgent {
    const a = this.mgr.registry().agentCreateWithStatus(n, ro, sk, sm, re, ctx, st);
    provisionNewAgentDatabase(this.mgr, a.id, a.version);
    if (a.status === AgentActive) {
      writeWorkspaceBaseline(this.mgr.registry(), a.id);
      void provisionStockLoopForAgent(this.mgr, a.id).catch((err: unknown) => {
        log.warn("provision stock loop", "agent", a.id, "err", err);
      });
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

  // SessionEventsByAgent reads the agent's own journal (§6a): the events of
  // the agent the session runs from, plus whatever rows a transition-period
  // write left in the registry — merged by seq, the one order that exists.
  sessionEventsByAgent(agentID: string): SessionEvent[] | null {
    const seen = new Set<number>();
    let out: SessionEvent[] | null = null;
    for (const st of this.journalStores(agentID)) {
      for (const e of st.sessionEventsByAgent(agentID) ?? []) {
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
  // Goals are agent-owned like the processes bound to them (§1): a goal lives
  // in the database of the agent that created it, and reads resolve wherever
  // the goal is held. The operator surface's writes (goal_create from the
  // daemon, config standing agents) seat in the default agent's database.
  // Goal writes journal state events into the store that holds them; the wire
  // journal follow keeps its single registry cursor until §6a splits it.
  goalGet(id: string): Goal | null {
    for (const st of this.eachOpenStore()) {
      const g = st.goalGet(id);
      if (g !== null) {
        return g;
      }
    }
    return this.mgr.registry().goalGet(id);
  }
  goalCreate(id: string, desc: string, parentID: string, parentType: string): void {
    this.operatorGoalStore().goalCreate(id, desc, parentID, parentType);
  }
  goalDelete(id: string): string[] | null {
    for (const st of this.eachOpenStore()) {
      const g = st.goalGet(id);
      if (g !== null) {
        return st.goalDelete(id);
      }
    }
    return this.mgr.registry().goalDelete(id);
  }
  goalUpdateStatus(id: string, status: string): void {
    for (const st of this.eachOpenStore()) {
      const g = st.goalGet(id);
      if (g !== null) {
        st.goalUpdateStatus(id, status);
        return;
      }
    }
    this.mgr.registry().goalUpdateStatus(id, status);
  }
  journalState(agentID: string, typ: string, payload: unknown): void {
    this.mgr.registry().journalState(agentID, typ, payload);
  }
  goalUpdateDescription(id: string, description: string): void {
    for (const st of this.eachOpenStore()) {
      const g = st.goalGet(id);
      if (g !== null) {
        st.goalUpdateDescription(id, description);
        return;
      }
    }
    this.mgr.registry().goalUpdateDescription(id, description);
  }
  // operatorGoalStore is the default agent's store, the home of the
  // operator's and config's goals; the registry is the legacy fallback.
  private operatorGoalStore(): MemoryStore {
    return this.ownerStore(DefaultAgentID);
  }

  userNotificationMarkSeen(id: string): void {
    this.mgr.registry().userNotificationMarkSeen(id);
  }

  // --- daemon-wide reads: fan out and merge ---

  goalList(): Goal[] | null {
    let out: Goal[] | null = null;
    const seen = new Set<string>();
    for (const st of this.eachOpenStore()) {
      for (const g of st.goalList() ?? []) {
        if (!seen.has(g.id)) {
          seen.add(g.id);
          (out ??= []).push(g);
        }
      }
    }
    for (const g of this.mgr.registry().goalList() ?? []) {
      if (!seen.has(g.id)) {
        seen.add(g.id);
        (out ??= []).push(g);
      }
    }
    if (out !== null) {
      out.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
    }
    return out;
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
      // The journal is split by origin (§6a): the session's events live in
      // its agent's database, so the count resolves through this router; the
      // goals/processes that guard it are its agent's own too (§1).
      const evs = this.sessionEventsByAgent(e.id);
      if (evs !== null) {
        sum.events = evs.length;
      }
      let prot = false;
      const g = this.goalGet(e.id);
      if (g !== null && g.status === "active") {
        prot = true;
      }
      const procs = this.processesOfSession(e.id);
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

  // sessionIndexGet reads a session's agent back from the registry index — the
  // reverse routing handleBoardCreate needs to send a post naming a
  // conversation to that conversation's agent's board (§6).
  sessionIndexGet(id: string): [string, boolean] {
    return this.mgr.registry().sessionIndexGet(id);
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
