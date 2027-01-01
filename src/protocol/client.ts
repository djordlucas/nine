/**
 * Port of client.go: a connection to a running daemon over a Unix socket (or
 * any reader/writer pair via ConnectIO). Messages are newline-delimited JSON.
 * All I/O is async in Node, so every method that talks to the wire is async.
 */
import net from "node:net";
import { spawn, ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  Msg, MsgType, ProgressEvent, AttachResult, StatusInfo, SessionInfo,
  ProcessInfo, ToolVersionsInfo, ToolSummary, PluginStatus,
  SandboxedToolStatus, CapabilityState, BoardTask, Agent, AgentLoop, AgentDefinition,
  AgentRunResult, AgentExportResult, SkillInfo, SkillDetail, BackupResult,
  WorkspaceArgs, DatabaseArgs, MemoryEntry, MemoryValue, GoalCreateResult,
  GoalDeleteResult, JournalEvent, PendingQuestion, RoleInfo, SelfModelEntry,
  TypeNewConversation, TypeAttach, TypeError, TypeConversationID, TypeOK,
  TypeResponse, TypeNotice, TypeConfig, TypeSelfModel, TypeStatus,
  TypeListGoals, TypeListNotifications, TypeListWorkflows, TypeWorkflowStop,
  TypeWorkflowFail, TypeSessionStop, TypeSessionDelete, TypeSessionRename,
  TypeSessionsList, TypeProcessList, TypeProcessShow, TypeToolDelete,
  TypeWasmTools, TypeToolVersions, TypeToolRestore, TypeProcessControl,
  TypeProcessSend, TypeProcessUpdate, TypeToolCall, TypeListSkills, TypeBackup, TypeWorkspace,
  TypeDatabase, TypeMemoryList, TypeMemoryGet, TypeSkillGet, TypeSkillCreate,
  TypeSkillUpdate, TypeSkillDelete, TypeMemorySet, TypeMemoryDelete,
  TypeGoalCreate, TypeGoalDelete, TypeGoalSetStatus, TypeSessionHistory,
  TypeSessionEvents, TypeWatch, TypeJournalFollow, TypeTurnCancel,
  TypeHumanInputAnswer, TypeListTools, TypePluginsList,
  TypeToolsList, TypeToolsReload, TypeListHumanRequests,
  TypeContext, TypeGrantsList, TypeGrantsDecide, TypeBoardList, TypeBoardGet,
  TypePluginCall, TypeWorkerToken,
  TypeBoardCreate, TypeBoardUpdate, TypeBoardDelete, TypeAgentList,
  TypeAgentGet, TypeAgentCreate, TypeAgentUpdate, TypeAgentDelete,
  TypeAgentRun, TypeAgentExport, TypeAgentImport, TypeAgentApprove,
  TypeAgentLoopGet, TypeAgentLoopAdopt, TypeAgentLoopRollback, TypeAgentLoopWrite,
  TypeRolesList, TypeSetPlanMode, TypeWorkerAnswer, StatusQueued,
  StatusTurnFailed, StatusJournalReset, BackupWorkspace, MaxLineBytes,
  TurnOutcome,
} from "./types.js";
import {
  newQueryMsg, newAttachMsg, newContextMsg, newUserTurnMsg,
  newWorkflowStopMsg, newWorkflowFailMsg, newSessionRenameMsg,
  newSessionStopMsg, newSessionDeleteMsg, newSessionsListMsg,
  newProcessShowMsg,
  newProcessUpdateMsg, newToolVersionsMsg, newToolRestoreMsg, newToolDeleteMsg,
  newProcessControlMsg, newProcessSendMsg, newProcessListMsg,
  newBoardListMsg, newBoardGetMsg, newBoardCreateMsg, newBoardUpdateMsg,
  newBoardDeleteMsg, newAgentListMsg, newAgentGetMsg,
  newAgentCreateMsg, newAgentUpdateMsg, newAgentDeleteMsg, newAgentRunMsg,
  newAgentExportMsg, newAgentImportMsg, newAgentApproveMsg,
  newAgentLoopGetMsg, newAgentLoopAdoptMsg, newAgentLoopRollbackMsg, newAgentLoopWriteMsg,
  newAgentWorkerRegisterMsg, newWorkerEventMsg, newWorkerResultMsg,
  newWorkerTokenMsg, newWorkerTokenValidateMsg, newWorkerAskMsg,
  newIndexTurnMsg, newSupervisorEventMsg, newRolesListMsg, newToolCallMsg,
  newPluginCallMsg, newToolCallTokenMsg, newGoalCreateMsg, newGoalDeleteMsg,
  newGoalSetStatusMsg, newGoalUpdateMsg, newSessionHistoryMsg, newSessionEventsMsg, newWatchMsg,
  newTurnCancelMsg, newJournalFollowMsg, newWasmToolsMsg,
  newHumanInputAnswerMsg, newGrantsDecideMsg, newBackupMsg, newWorkspaceMsg,
  newDatabaseMsg, newMemoryGetMsg, newMemorySetMsg, newMemoryDeleteMsg,
  newSkillGetMsg, newSkillCreateMsg, newSkillUpdateMsg, newSkillDeleteMsg,
  newSetPlanModeMsg, toProgressEvent,
} from "./messages.js";

/** Reports whether a daemon is listening on sock. */
export async function canConnect(sock: string): Promise<boolean> {
  return new Promise((resolve) => {
    const conn = net.connect(sock);
    const done = (ok: boolean) => {
      conn.destroy();
      resolve(ok);
    };
    conn.setTimeout(200);
    conn.once("connect", () => done(true));
    conn.once("timeout", () => done(false));
    conn.once("error", () => done(false));
  });
}

/**
 * Starts the daemon if none is listening on sock. binary is the path to the
 * nine executable. Returns the started process if we launched it, or null if
 * one was already running. The daemon is spawned detached (new session) with
 * stdio to /dev/null so closing the terminal does not SIGHUP it.
 */
export async function ensureDaemon(sock: string, binary: string): Promise<ChildProcess | null> {
  if (await canConnect(sock)) return null;
  // A .js entry (the TS port's dist/cmd/nine/main.js) is not directly
  // executable — run it through the node binary instead.
  const throughNode = /\.(js|mjs|cjs)$/.test(binary);
  const cmd = throughNode
    ? spawn(process.execPath, [binary, "daemon"], {
        detached: true, // Setsid: new session, no SIGHUP from the terminal
        stdio: "ignore", // the daemon owns its log destination
      })
    : spawn(binary, ["daemon"], {
        detached: true,
        stdio: "ignore",
      });
  cmd.unref();
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (await canConnect(sock)) return cmd;
  }
  cmd.kill();
  throw new Error(
    `daemon did not start within 5s; check its log (see NINE_LOG_FILE in docs/configuration.md) or run ${JSON.stringify(binary + " daemon")} in the foreground to see why`,
  );
}

/**
 * A line reader sized for the wire protocol: newline-delimited JSON with a
 * MaxLineBytes bound per message (a reply routinely exceeds a 64 KiB default).
 */
export class LineReader {
  private buf: Buffer = Buffer.alloc(0);
  private pending: Buffer[] = [];
  private waiters: Array<{
    resolve: (line: Buffer | null) => void;
    reject: (err: Error) => void;
  }> = [];
  private error: Error | null = null;
  private ended = false;

  constructor(r: Readable) {
    r.on("data", (chunk: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk as Buffer]) : (chunk as Buffer);
      this.drain();
    });
    r.on("end", () => {
      this.ended = true;
      this.drain();
    });
    r.on("error", (err: Error) => {
      this.error = err;
      this.ended = true;
      this.drain();
    });
  }

  private drain() {
    for (;;) {
      const idx = this.buf.indexOf(0x0a);
      if (idx >= 0) {
        const line = this.buf.subarray(0, idx);
        this.buf = this.buf.subarray(idx + 1);
        if (line.length > MaxLineBytes) {
          const err = new Error("token too long");
          this.fail(err);
          return;
        }
        const w = this.waiters.shift();
        if (w) w.resolve(line);
        else this.pending.push(line);
        continue;
      }
      if (this.buf.length > MaxLineBytes) {
        const err = new Error("token too long");
        this.fail(err);
        return;
      }
      if (this.ended) {
        const w = this.waiters.shift();
        if (w) {
          if (this.error) w.reject(this.error);
          else w.resolve(null); // clean EOF
        }
        return;
      }
      return;
    }
  }

  private fail(err: Error) {
    this.error = err;
    this.ended = true;
    this.drain();
  }

  /** Reads one line (without the newline). Resolves null on clean EOF. */
  readLine(): Promise<Buffer | null> {
    const p = this.pending?.shift();
    if (p !== undefined) return Promise.resolve(p);
    if (this.error) return Promise.reject(this.error);
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }
}

/** Client is a connection to a running daemon. */
export class Client {
  private conn: net.Socket | null;
  private r: Readable;
  private w: Writable;
  private lines: LineReader;

  private constructor(conn: net.Socket | null, r: Readable, w: Writable) {
    this.conn = conn;
    this.r = r;
    this.w = w;
    this.lines = new LineReader(r);
  }

  /** Dials the daemon's Unix socket. */
  static connect(socketPath: string): Promise<Client> {
    return new Promise((resolve, reject) => {
      const conn = net.connect(socketPath);
      conn.once("connect", () => resolve(new Client(conn, conn, conn)));
      conn.once("error", (err) => reject(err));
    });
  }

  /**
   * Speaks the daemon protocol over any reader/writer pair — a wasm module's
   * stdio, bridged to the daemon socket by the wasm-runner, has no sockets.
   */
  static connectIO(r: Readable, w: Writable): Client {
    return new Client(null, r, w);
  }

  close(): void {
    if (this.conn) this.conn.destroy();
  }

  private async send(m: Msg): Promise<void> {
    const line = JSON.stringify(m) + "\n";
    if (this.w.write(line) === false) {
      await new Promise<void>((resolve, reject) => {
        this.w.once("drain", resolve);
        this.w.once("error", reject);
      });
    }
  }

  /** Reads one daemon→client message. */
  async recv(): Promise<Msg> {
    const line = await this.lines.readLine();
    if (line === null) throw new Error("connection closed");
    return JSON.parse(line.toString("utf8")) as Msg;
  }

  /** NewConversation asks the daemon to create a new, non-interactive conversation. */
  async newConversation(): Promise<string> {
    const [id] = await this.newConversationInteractive(false);
    return id;
  }

  /** Creates a conversation, marking it interactive (HITL-eligible) when interactive is true. */
  async newConversationInteractive(interactive: boolean): Promise<[id: string, role: string, instanceName: string]> {
    return this.newConversationWithRole(interactive, "");
  }

  /** NewConversationWithRole is newConversationInteractive with the agent (role) the conversation runs as. */
  async newConversationWithRole(interactive: boolean, role: string): Promise<[id: string, roleOut: string, instanceName: string]> {
    await this.send({ type: TypeNewConversation, interactive, role });
    const reply = await this.recv();
    if (reply.type === TypeError) throw new Error(`daemon: ${reply.text}`);
    if (reply.type !== TypeConversationID) throw new Error(`unexpected reply: ${reply.type}`);
    return [reply.id ?? "", reply.role ?? "", reply.instance_name ?? ""];
  }

  /**
   * Reconnects to an existing conversation and returns the resolved agent ID,
   * display name, buffered events from while no client was connected, and the
   * last completed response.
   */
  async attach(agentID: string): Promise<AttachResult> {
    await this.send(newAttachMsg(agentID));
    const reply = await this.recv();
    if (reply.type === TypeError) throw new Error(`daemon: ${reply.text}`);
    if (reply.type !== TypeOK) throw new Error(`unexpected reply: ${reply.type}`);
    const resolved = reply.agent_id || agentID;
    return {
      agentId: resolved,
      name: reply.name ?? "",
      instanceName: reply.instance_name ?? "",
      role: reply.role ?? "",
      replayEvents: reply.replay_events ?? [],
      pendingResponse: reply.pending_response ?? "",
      history: reply.history ?? [],
    };
  }

  /** Sends a user message and returns the assistant's response, discarding progress events. */
  async turn(agentID: string, text: string): Promise<string> {
    return this.turnWithProgress(agentID, text, null);
  }

  /** Sends a user message and calls onProgress for each tool event before the final response. */
  async turnWithProgress(agentID: string, text: string, onProgress: ((e: ProgressEvent) => void) | null): Promise<string> {
    return this.turnWithProgressInternal(agentID, text, false, onProgress);
  }

  /** Like turnWithProgress but forces native thinking / the analysis pass for this turn (/think). */
  async turnForced(agentID: string, text: string, onProgress: ((e: ProgressEvent) => void) | null): Promise<string> {
    return this.turnWithProgressInternal(agentID, text, true, onProgress);
  }

  private async turnWithProgressInternal(
    agentID: string,
    text: string,
    forceThink: boolean,
    onProgress: ((e: ProgressEvent) => void) | null,
  ): Promise<string> {
    const msg = newUserTurnMsg(agentID, text);
    msg.force_think = forceThink;
    await this.send(msg);
    for (;;) {
      const m = await this.recv();
      const { event, ok } = toProgressEvent(m);
      if (ok) {
        if (onProgress) onProgress(event);
        continue;
      }
      switch (m.type) {
        case TypeResponse: {
          const done = await this.recv(); // consume the trailing "done"
          if (done.type === TypeError) throw new Error(`daemon: ${done.text}`);
          return m.text ?? "";
        }
        case TypeError:
          throw new Error(`daemon: ${m.text}`);
        default:
          throw new Error(`unexpected reply: ${m.type}`);
      }
    }
  }

  /**
   * Sends a user turn and waits for it to settle, discarding progress events.
   * Returns [outcome, text, err]: text is the reply for TurnOutcome.Completed,
   * the error for TurnOutcome.Failed, the notice for TurnOutcome.Queued; err
   * is set only when the daemon rejected the request outright or the
   * connection failed.
   */
  async submitTurn(agentID: string, text: string, forceThink: boolean): Promise<[TurnOutcome, string, Error | null]> {
    const msg = newUserTurnMsg(agentID, text);
    msg.force_think = forceThink;
    try {
      await this.send(msg);
      for (;;) {
        const m = await this.recv();
        if (m.type === TypeNotice && m.status === StatusQueued) {
          return [TurnOutcome.Queued, m.text ?? "", null];
        }
        if (m.type === TypeError && m.status === StatusTurnFailed) {
          return [TurnOutcome.Failed, m.text ?? "", null];
        }
        if (m.type === TypeError) return [TurnOutcome.Completed, "", new Error(`daemon: ${m.text}`)];
        if (m.type === TypeResponse) {
          const done = await this.recv();
          if (done.type === TypeError) return [TurnOutcome.Completed, "", new Error(`daemon: ${done.text}`)];
          return [TurnOutcome.Completed, m.text ?? "", null];
        }
      }
    } catch (err) {
      return [TurnOutcome.Completed, "", err as Error];
    }
  }

  /**
   * Delivers a human's answer to a pending ask_human request. Sent on its own
   * connection (the turn's connection is blocked reading the in-flight
   * stream); resolves once the daemon acknowledges.
   */
  async answerHuman(agentID: string, requestID: string, answer: string): Promise<void> {
    await this.send(newHumanInputAnswerMsg(agentID, requestID, answer));
    const reply = await this.recv();
    await expectReply(reply, TypeHumanInputAnswer);
  }

  /**
   * Sends a user turn on a fresh connection while the main turn stream is in
   * flight. The daemon detects the worker is busy and queues the message,
   * answering with a notice. Returns the notice text.
   */
  async queueTurn(agentID: string, text: string): Promise<string> {
    await this.send(newUserTurnMsg(agentID, text));
    for (;;) {
      const m = await this.recv();
      switch (m.type) {
        case TypeNotice:
          return m.text ?? "";
        case TypeError:
          throw new Error(`daemon: ${m.text}`);
      }
    }
  }

  /** Config returns the configuration the daemon runs with, as TOML (credentials hidden). */
  async config(): Promise<string> {
    await this.send(newQueryMsg(TypeConfig));
    const reply = await this.recv();
    await expectReply(reply, TypeConfig);
    return reply.text ?? "";
  }

  /** SelfModel returns the keys that ride in every turn's self-model block. */
  async selfModel(): Promise<SelfModelEntry[]> {
    await this.send(newQueryMsg(TypeSelfModel));
    const reply = await this.recv();
    await expectReply(reply, TypeSelfModel);
    return JSON.parse(reply.text ?? "null") as SelfModelEntry[];
  }

  /** Status requests daemon status information. */
  async status(): Promise<StatusInfo> {
    await this.send(newQueryMsg(TypeStatus));
    const reply = await this.recv();
    await expectReply(reply, TypeStatus);
    return JSON.parse(reply.text ?? "null") as StatusInfo;
  }

  /** ListGoals requests the goal list from the daemon. Returns raw JSON. */
  async listGoals(): Promise<string> {
    return this.queryList(TypeListGoals);
  }

  /** ListNotifications requests the notification feed. When all, the full history without marking seen. */
  async listNotifications(all: boolean): Promise<string> {
    const m = newQueryMsg(TypeListNotifications);
    if (all) m.text = "--all";
    await this.send(m);
    const reply = await this.recv();
    await expectReply(reply, TypeListNotifications);
    return reply.text ?? "";
  }

  /** ListWorkflows requests the workflow list. Returns raw JSON. */
  async listWorkflows(): Promise<string> {
    return this.queryList(TypeListWorkflows);
  }

  /** StopWorkflow sends workflow_stop to cancel an active workflow. */
  async stopWorkflow(id: string): Promise<void> {
    await this.send(newWorkflowStopMsg(id));
    const reply = await this.recv();
    await expectReply(reply, TypeWorkflowStop);
  }

  /** FailWorkflow sends workflow_fail to mark workflow(s) as failed. */
  async failWorkflow(id: string, all: boolean): Promise<void> {
    await this.send(newWorkflowFailMsg(all ? "--all" : id));
    const reply = await this.recv();
    await expectReply(reply, TypeWorkflowFail);
  }

  /** RenameSession gives a conversation a display name; returns the name as stored. */
  async renameSession(id: string, name: string): Promise<string> {
    await this.send(newSessionRenameMsg(id, name));
    const reply = await this.recv();
    await expectReply(reply, TypeSessionRename);
    return reply.name ?? "";
  }

  /** StopSession terminates a session (or all when all), returning the daemon's outcome. */
  async stopSession(id: string, all: boolean): Promise<string> {
    await this.send(newSessionStopMsg(id, all));
    const reply = await this.recv();
    await expectReply(reply, TypeSessionStop);
    return reply.text ?? "";
  }

  /** ListSessions requests the session roster. */
  async listSessions(): Promise<SessionInfo[]> {
    await this.send(newSessionsListMsg());
    const reply = await this.recv();
    await expectReply(reply, TypeSessionsList);
    return JSON.parse(reply.text ?? "null") as SessionInfo[];
  }

  /** DeleteSession erases a session and everything keyed to it. */
  async deleteSession(id: string): Promise<string> {
    await this.send(newSessionDeleteMsg(id));
    const reply = await this.recv();
    await expectReply(reply, TypeSessionDelete);
    return reply.text ?? "";
  }

  /** ListProcesses requests the process roster. */
  async listProcesses(): Promise<ProcessInfo[]> {
    await this.send(newProcessListMsg());
    const reply = await this.recv();
    await expectReply(reply, TypeProcessList);
    return JSON.parse(reply.text ?? "null") as ProcessInfo[];
  }

  /** ShowProcess requests one process in detail, with up to n recent activity lines. */
  async showProcess(id: string, n: number): Promise<ProcessInfo> {
    await this.send(newProcessShowMsg(id, n));
    const reply = await this.recv();
    await expectReply(reply, TypeProcessShow);
    return JSON.parse(reply.text ?? "null") as ProcessInfo;
  }

  /** DeleteTool deletes a tool Nine wrote; returns the daemon's outcome. */
  async deleteTool(name: string): Promise<string> {
    return this.textRequest(newToolDeleteMsg(name), TypeToolDelete);
  }

  /** WasmTools sends one wasm_tools op and returns the reply text (JSON for the read ops). */
  async wasmTools(op: string, hash: string, input: string): Promise<string> {
    return this.textRequest(newWasmToolsMsg(op, hash, input), TypeWasmTools);
  }

  /** ToolVersions returns a tool Nine wrote with its kept versions. */
  async toolVersions(name: string): Promise<ToolVersionsInfo> {
    const text = await this.textRequest(newToolVersionsMsg(name), TypeToolVersions);
    return JSON.parse(text) as ToolVersionsInfo;
  }

  /** RestoreTool makes a version of a tool Nine wrote current again. */
  async restoreTool(name: string, version: number): Promise<string> {
    return this.textRequest(newToolRestoreMsg(name, version), TypeToolRestore);
  }

  /** ControlProcess starts or stops a process as the operator ("start" | "stop"). */
  async controlProcess(id: string, action: string): Promise<string> {
    return this.textRequest(newProcessControlMsg(id, action), TypeProcessControl);
  }

  /** SendProcess gives a live process a message from the operator as its next trigger. */
  async updateProcess(id: string, patch: unknown): Promise<string> {
    await this.send(newProcessUpdateMsg(id, JSON.stringify(patch)));
    const reply = await this.recv();
    await expectReply(reply, TypeProcessUpdate);
    return reply.text ?? "";
  }

  async sendProcess(id: string, text: string): Promise<string> {
    return this.textRequest(newProcessSendMsg(id, text), TypeProcessSend);
  }

  private async textRequest(m: Msg, want: MsgType): Promise<string> {
    await this.send(m);
    const reply = await this.recv();
    await expectReply(reply, want);
    return reply.text ?? "";
  }

  /** CallTool invokes one tool once, for testing, and returns the raw envelope JSON. */
  async callTool(tool: string, args: unknown, liveState: boolean): Promise<string> {
    await this.send(newToolCallMsg(tool, args, liveState));
    const reply = await this.recv();
    await expectReply(reply, TypeToolCall);
    return reply.text ?? "";
  }

  /** CallToolWithToken is callTool carrying a scoped worker bearer token. */
  async callToolWithToken(tool: string, args: unknown, token: string): Promise<string> {
    await this.send(newToolCallTokenMsg(tool, args, token));
    const reply = await this.recv();
    await expectReply(reply, TypeToolCall);
    return reply.text ?? "";
  }

  /** ListSkills requests the skill catalog (no bodies). */
  async listSkills(): Promise<SkillInfo[]> {
    const raw = await this.queryList(TypeListSkills);
    return (JSON.parse(raw) as { skills: SkillInfo[] }).skills;
  }

  /** Backup asks the daemon to write a snapshot to a temporary file. */
  async backup(withWorkspace: boolean): Promise<BackupResult> {
    return this.roundTrip(newBackupMsg(withWorkspace));
  }

  /** Workspace runs a workspace file operation and decodes its reply into out. */
  async workspace<T>(action: string, args: WorkspaceArgs): Promise<T> {
    return this.roundTrip<T>(newWorkspaceMsg(action, args));
  }

  /** Database runs a database operation and decodes its reply into out. */
  async database<T>(action: string, args: DatabaseArgs): Promise<T> {
    return this.roundTrip<T>(newDatabaseMsg(action, args));
  }

  /** MemoryList lists the key-value memory's keys, with their sizes. */
  async memoryList(): Promise<MemoryEntry[]> {
    return this.roundTrip<MemoryEntry[]>(newQueryMsg(TypeMemoryList));
  }

  /** MemoryGet reads one key of the key-value memory. */
  async memoryGet(key: string): Promise<MemoryValue> {
    return this.roundTrip<MemoryValue>(newMemoryGetMsg(key));
  }

  /** GetSkill requests one skill with its body. */
  async getSkill(name: string): Promise<SkillDetail> {
    return this.roundTrip<SkillDetail>(newSkillGetMsg(name));
  }

  /** SkillCreate writes a new skill (operator REST only). */
  async skillCreate(name: string, description: string, tags: string[], content: string): Promise<SkillDetail> {
    return this.roundTrip<SkillDetail>(newSkillCreateMsg(name, description, tags, content));
  }

  /** SkillUpdate patches one skill; only the patch's fields change. */
  async skillUpdate(name: string, patch: Record<string, unknown>): Promise<SkillDetail> {
    return this.roundTrip<SkillDetail>(newSkillUpdateMsg(name, patch));
  }

  /** SkillDelete removes one skill by name. */
  async skillDelete(name: string): Promise<void> {
    await this.roundTripText(newSkillDeleteMsg(name));
  }

  /** MemorySet sets one key of the key-value memory (operator REST only). */
  async memorySet(key: string, value: string): Promise<void> {
    await this.roundTripText(newMemorySetMsg(key, value));
  }

  /** MemoryDelete removes one key of the key-value memory. */
  async memoryDelete(key: string): Promise<void> {
    await this.roundTripText(newMemoryDeleteMsg(key));
  }

  private async roundTripText(m: Msg): Promise<void> {
    await this.send(m);
    const reply = await this.recv();
    await expectReply(reply, m.type);
  }

  /** CreateGoal creates a goal on the operator's behalf. */
  async createGoal(description: string, parentID: string, schedule: string, role: string): Promise<GoalCreateResult> {
    return this.roundTrip<GoalCreateResult>(newGoalCreateMsg(description, parentID, schedule, role));
  }

  /** DeleteGoal deletes a goal and its sub-goals, and stops its pursue session. */
  async deleteGoal(id: string): Promise<GoalDeleteResult> {
    return this.roundTrip<GoalDeleteResult>(newGoalDeleteMsg(id));
  }

  /** SetGoalStatus sets a goal's status as the operator; returns the updated goal. */
  async setGoalStatus(id: string, status: string): Promise<unknown> {
    return this.roundTrip<unknown>(newGoalSetStatusMsg(id, status));
  }

  /** UpdateGoal edits a goal's description, schedule or pursue role as the operator. */
  async updateGoal(id: string, description: string, schedule: string, role: string): Promise<unknown> {
    return this.roundTrip<unknown>(newGoalUpdateMsg(id, description, schedule, role));
  }

  /** SessionHistory requests a session's transcript from the journal. */
  async sessionHistory(agentID: string): Promise<Msg[]> {
    return this.roundTrip<Msg[]>(newSessionHistoryMsg(agentID));
  }

  /** SessionEvents requests a session's raw event journal. turn: 0 all, N turn N, -1 latest. */
  async sessionEvents(agentID: string, turn: number): Promise<JournalEvent[]> {
    return this.roundTrip<JournalEvent[]>(newSessionEventsMsg(agentID, turn));
  }

  /**
   * Watch turns this connection into a feed of agentID's progress events.
   * Returns once the daemon accepts; nextEvent then reads the feed.
   */
  async watch(agentID: string): Promise<void> {
    await this.send(newWatchMsg(agentID));
    const reply = await this.recv();
    await expectReply(reply, TypeWatch);
  }

  /**
   * FollowJournal turns this connection into a feed of the journal after seq
   * after (0: from now, with up to tail earlier events first). Returns
   * [start, reset]; nextJournal then reads the feed.
   */
  async followJournal(after: number, tail: number): Promise<[start: number, reset: boolean]> {
    await this.send(newJournalFollowMsg(after, tail));
    const reply = await this.recv();
    await expectReply(reply, TypeJournalFollow);
    return [reply.after ?? 0, reply.status === StatusJournalReset];
  }

  /** NextJournal blocks for the next batch of events on a followed journal. */
  async nextJournal(): Promise<JournalEvent[]> {
    const reply = await this.recv();
    await expectReply(reply, TypeJournalFollow);
    return JSON.parse(reply.text ?? "null") as JournalEvent[];
  }

  /** CancelTurn cancels the turn agentID is running; false means the session was idle. */
  async cancelTurn(agentID: string): Promise<boolean> {
    await this.send(newTurnCancelMsg(agentID));
    const reply = await this.recv();
    await expectReply(reply, TypeTurnCancel);
    return reply.text === "cancelled";
  }

  /** ListHumanRequests returns the ask_human questions waiting for an answer. */
  async listHumanRequests(): Promise<PendingQuestion[]> {
    return this.roundTrip<PendingQuestion[]>(newQueryMsg(TypeListHumanRequests));
  }

  /** NextEvent blocks for the next message on a watched connection. */
  nextEvent(): Promise<Msg> {
    return this.recv();
  }

  /** Sends m, expects its type echoed back, decodes the JSON payload in Text. */
  private async roundTrip<T>(m: Msg): Promise<T> {
    await this.send(m);
    const reply = await this.recv();
    await expectReply(reply, m.type);
    return JSON.parse(reply.text ?? "null") as T;
  }

  private async queryList(msgType: MsgType): Promise<string> {
    await this.send(newQueryMsg(msgType));
    const reply = await this.recv();
    await expectReply(reply, msgType);
    return reply.text ?? "";
  }

  /** Context requests a breakdown of the session's assembled context as raw JSON. No LLM call. */
  async context(agentID: string): Promise<string> {
    await this.send(newContextMsg(agentID));
    const reply = await this.recv();
    await expectReply(reply, TypeContext);
    return reply.text ?? "";
  }

  /** ListTools requests all tool definitions from all loaded plugins. */
  async listTools(): Promise<ToolSummary[]> {
    await this.send(newQueryMsg(TypeListTools));
    const reply = await this.recv();
    await expectReply(reply, TypeListTools);
    return JSON.parse(reply.text ?? "null") as ToolSummary[];
  }

  /** ListPlugins requests the daemon's plugin roster. */
  async listPlugins(): Promise<PluginStatus[]> {
    return this.pluginStatusQuery(TypePluginsList);
  }

  /** ListSandboxedTools requests the sandboxed-tool roster. */
  async listSandboxedTools(): Promise<SandboxedToolStatus[]> {
    return this.sandboxedToolQuery(TypeToolsList);
  }

  /** ReloadSandboxedTools asks the daemon to re-scan the sandboxed-tool directory. */
  async reloadSandboxedTools(): Promise<SandboxedToolStatus[]> {
    return this.sandboxedToolQuery(TypeToolsReload);
  }

  private async sandboxedToolQuery(msgType: MsgType): Promise<SandboxedToolStatus[]> {
    await this.send(newQueryMsg(msgType));
    const reply = await this.recv();
    await expectReply(reply, msgType);
    return JSON.parse(reply.text ?? "null") as SandboxedToolStatus[];
  }

  private async pluginStatusQuery(msgType: MsgType): Promise<PluginStatus[]> {
    await this.send(newQueryMsg(msgType));
    const reply = await this.recv();
    await expectReply(reply, msgType);
    return JSON.parse(reply.text ?? "null") as PluginStatus[];
  }

  /** PluginCall calls a plugin tool directly, bypassing the LLM agent. */
  async pluginCall(tool: string, args: unknown): Promise<string> {
    await this.send(newPluginCallMsg(tool, args));
    const reply = await this.recv();
    await expectReply(reply, TypePluginCall);
    return reply.text ?? "";
  }

  /** RegisterAgentWorker announces an agent-worker child on the daemon socket. */
  async registerAgentWorker(agentID: string, role: string, parentID: string, pid: number): Promise<void> {
    await this.send(newAgentWorkerRegisterMsg(agentID, role, parentID, pid));
    const reply = await this.recv();
    await expectReply(reply, TypeOK);
  }

  /** SendWorkerEvent appends one progress/journal event from an agent-worker child. */
  async sendWorkerEvent(ev: Msg): Promise<void> {
    await this.send(newWorkerEventMsg(ev));
    const reply = await this.recv();
    await expectReply(reply, TypeOK);
  }

  /** SendWorkerResult delivers an agent-worker child's final answer for a board task. */
  async sendWorkerResult(taskID: string, result: string, status: string): Promise<void> {
    await this.send(newWorkerResultMsg("", taskID, result, status));
    const reply = await this.recv();
    await expectReply(reply, TypeOK);
  }

  /** MintWorkerToken mints a scoped, short-lived bearer token; only its hash is stored. */
  async mintWorkerToken(agentID: string, role: string, ttlSeconds: number): Promise<string> {
    await this.send(newWorkerTokenMsg(agentID, role, ttlSeconds));
    const reply = await this.recv();
    await expectReply(reply, TypeWorkerToken);
    return reply.text ?? "";
  }

  /** ValidateWorkerToken asks the daemon whether raw is a live worker token. */
  async validateWorkerToken(raw: string): Promise<string> {
    await this.send(newWorkerTokenValidateMsg(raw));
    const reply = await this.recv();
    if (reply.type === TypeError) throw new Error(`daemon: ${reply.text}`);
    return reply.text ?? "";
  }

  /** IndexTurn hands one completed turn to the daemon's related-session indexer. */
  async indexTurn(agentID: string, payload: unknown): Promise<void> {
    return this.indexTurnWithToken(agentID, payload, "");
  }

  /** IndexTurnWithToken is indexTurn carrying a scoped worker token. */
  async indexTurnWithToken(agentID: string, payload: unknown, token: string): Promise<void> {
    const m = newIndexTurnMsg(agentID, payload);
    m.token = token;
    await this.send(m);
    const reply = await this.recv();
    await expectReply(reply, TypeOK);
  }

  /** SupervisorEvent forwards one journaled supervisor event from a supervisor-worker child. */
  async supervisorEvent(seq: number, agentID: string, kind: string, payload: string): Promise<void> {
    await this.send(newSupervisorEventMsg(seq, agentID, kind, payload));
    const reply = await this.recv();
    await expectReply(reply, TypeOK);
  }

  /** AskWorker raises a human question from an agent-worker child, blocking for the answer. */
  async askWorker(question: string, options: string[], parentID: string): Promise<string> {
    await this.send(newWorkerAskMsg(question, options, parentID));
    let reply = await this.recv();
    await expectReply(reply, TypeOK);
    for (;;) {
      const m = await this.recv();
      switch (m.type) {
        case TypeWorkerAnswer:
          return m.answer ?? "";
        case TypeError:
          throw new Error(`daemon: ${m.text}`);
      }
    }
  }

  /** SetPlanMode changes the reasoning mode (off | plan-only | always) for a session live. */
  async setPlanMode(agentID: string, mode: string): Promise<string> {
    await this.send(newSetPlanModeMsg(agentID, mode));
    const reply = await this.recv();
    await expectReply(reply, TypeSetPlanMode);
    return reply.text ?? "";
  }

  /** ListCapabilities requests the capability picture: grants in force and pending requests. */
  async listCapabilities(): Promise<CapabilityState> {
    await this.send(newQueryMsg(TypeGrantsList));
    const reply = await this.recv();
    await expectReply(reply, TypeGrantsList);
    return JSON.parse(reply.text ?? "null") as CapabilityState;
  }

  /** DecideCapability settles a capability request or revokes a grant. */
  async decideCapability(id: string, action: string, agentID = ""): Promise<string> {
    await this.send(newGrantsDecideMsg(id, action, agentID));
    const reply = await this.recv();
    await expectReply(reply, TypeGrantsDecide);
    return reply.text ?? "";
  }

  // decideCapabilityAgent applies a per-agent grant action (§7a: the workspace
  // capability's grant/deny/revoke); the request id is unused and empty.
  async decideCapabilityAgent(agentID: string, action: string): Promise<string> {
    return this.decideCapability("", action, agentID);
  }

  // --- Board operator CRUD ---

  /** BoardList returns board tasks, optionally filtered to one status. */
  async boardList(status: string): Promise<BoardTask[]> {
    await this.send(newBoardListMsg(status));
    const reply = await this.recv();
    await expectReply(reply, TypeBoardList);
    return JSON.parse(reply.text ?? "null") as BoardTask[];
  }

  /** BoardGet returns one board task. */
  async boardGet(id: string): Promise<BoardTask> {
    await this.send(newBoardGetMsg(id));
    const reply = await this.recv();
    await expectReply(reply, TypeBoardGet);
    return JSON.parse(reply.text ?? "null") as BoardTask;
  }

  /** BoardCreate posts a task as the operator. */
  async boardCreate(title: string, spec: string, role: string, priority: number, postedBy: string, agentID = ""): Promise<BoardTask> {
    await this.send(newBoardCreateMsg(title, spec, role, priority, postedBy, agentID));
    const reply = await this.recv();
    await expectReply(reply, TypeBoardCreate);
    return JSON.parse(reply.text ?? "null") as BoardTask;
  }

  // boardCreateFor posts to a named agent's board (adr/agent-db-consolidation.md
  // §6); boardCreate posts to the default agent's board.
  async boardCreateFor(agentID: string, title: string, spec: string, role: string, priority: number, postedBy: string): Promise<BoardTask> {
    return this.boardCreate(title, spec, role, priority, postedBy, agentID);
  }

  /** BoardUpdate patches one task as the operator. */
  async boardUpdate(id: string, patch: Record<string, unknown>): Promise<BoardTask> {
    await this.send(newBoardUpdateMsg(id, patch));
    const reply = await this.recv();
    await expectReply(reply, TypeBoardUpdate);
    return JSON.parse(reply.text ?? "null") as BoardTask;
  }

  /** BoardDelete removes one task as the operator. */
  async boardDelete(id: string): Promise<void> {
    await this.send(newBoardDeleteMsg(id));
    const reply = await this.recv();
    await expectReply(reply, TypeBoardDelete);
  }

  // --- Agent verbs ---

  async agentList(): Promise<Agent[]> {
    await this.send(newAgentListMsg());
    const reply = await this.recv();
    await expectReply(reply, TypeAgentList);
    return JSON.parse(reply.text ?? "null") as Agent[];
  }

  async agentGet(id: string): Promise<Agent> {
    await this.send(newAgentGetMsg(id));
    const reply = await this.recv();
    await expectReply(reply, TypeAgentGet);
    return JSON.parse(reply.text ?? "null") as Agent;
  }

  async agentCreate(def: AgentDefinition): Promise<Agent> {
    await this.send(newAgentCreateMsg(def));
    const reply = await this.recv();
    await expectReply(reply, TypeAgentCreate);
    return JSON.parse(reply.text ?? "null") as Agent;
  }

  async agentUpdate(id: string, patch: Record<string, unknown>): Promise<Agent> {
    await this.send(newAgentUpdateMsg(id, patch));
    const reply = await this.recv();
    await expectReply(reply, TypeAgentUpdate);
    return JSON.parse(reply.text ?? "null") as Agent;
  }

  async agentDelete(id: string): Promise<void> {
    await this.send(newAgentDeleteMsg(id));
    const reply = await this.recv();
    await expectReply(reply, TypeAgentDelete);
  }

  /** AgentRun starts a conversation from the stored agent. */
  async agentRun(id: string, interactive: boolean): Promise<AgentRunResult> {
    await this.send(newAgentRunMsg(id, interactive));
    const reply = await this.recv();
    await expectReply(reply, TypeAgentRun);
    return JSON.parse(reply.text ?? "null") as AgentRunResult;
  }

  /** AgentExport returns the agent's bundle tar. */
  async agentExport(id: string): Promise<AgentExportResult> {
    await this.send(newAgentExportMsg(id));
    const reply = await this.recv();
    await expectReply(reply, TypeAgentExport);
    return JSON.parse(reply.text ?? "null") as AgentExportResult;
  }

  /** AgentImport imports a bundle tar; returns the staged agent (approve before running). */
  async agentImport(tarBytes: Uint8Array): Promise<Agent> {
    await this.send(newAgentImportMsg(tarBytes));
    const reply = await this.recv();
    await expectReply(reply, TypeAgentImport);
    return JSON.parse(reply.text ?? "null") as Agent;
  }

  /** AgentApprove approves a staged (imported) agent. */
  async agentApprove(id: string): Promise<Agent> {
    await this.send(newAgentApproveMsg(id));
    const reply = await this.recv();
    await expectReply(reply, TypeAgentApprove);
    return JSON.parse(reply.text ?? "null") as Agent;
  }

  /** AgentLoopGet returns the agent's current loop: the blob's provenance,
   * capability declarations, host ABI, and its adoption state (§2). */
  async agentLoopGet(id: string): Promise<AgentLoop> {
    await this.send(newAgentLoopGetMsg(id));
    const reply = await this.recv();
    await expectReply(reply, TypeAgentLoopGet);
    return JSON.parse(reply.text ?? "null") as AgentLoop;
  }

  /** AgentLoopAdopt records a new loop for the agent and enters probation:
   * blob is the adoption request as JSON (base64 module plus provenance). */
  async agentLoopAdopt(id: string, blob: unknown): Promise<string> {
    await this.send(newAgentLoopAdoptMsg(id, JSON.stringify(blob)));
    const reply = await this.recv();
    await expectReply(reply, TypeAgentLoopAdopt);
    return reply.text ?? "";
  }

  /** AgentLoopRollback rolls the agent back to its previous loop. */
  async agentLoopRollback(id: string): Promise<string> {
    await this.send(newAgentLoopRollbackMsg(id));
    const reply = await this.recv();
    await expectReply(reply, TypeAgentLoopRollback);
    return reply.text ?? "";
  }

  /** AgentLoopWrite authors a loop from JS source (§2): the daemon-side
   * Javy toolchain compiles it — never client-side, never agent-run — and
   * the blob is adopted into probation with the source recorded beside it. */
  async agentLoopWrite(id: string, loop: unknown): Promise<string> {
    await this.send(newAgentLoopWriteMsg(id, JSON.stringify(loop)));
    const reply = await this.recv();
    await expectReply(reply, TypeAgentLoopWrite);
    return reply.text ?? "";
  }

  /** RolesList returns the role registry. */
  async rolesList(): Promise<RoleInfo[]> {
    await this.send(newRolesListMsg());
    const reply = await this.recv();
    await expectReply(reply, TypeRolesList);
    return JSON.parse(reply.text ?? "null") as RoleInfo[];
  }
}

/**
 * Validates a reply before a caller reads its payload: a daemon error becomes
 * an Error, and anything other than want is refused.
 */
export async function expectReply(reply: Msg, want: MsgType): Promise<void> {
  if (reply.type === TypeError) throw new Error(`daemon: ${reply.text}`);
  if (reply.type !== want) {
    throw new Error(`unexpected reply: got ${JSON.stringify(reply.type)}, want ${JSON.stringify(want)}`);
  }
}

export { BackupWorkspace };
