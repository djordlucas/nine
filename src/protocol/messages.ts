/**
 * Message constructors and helpers — port of protocol.go's constructors and
 * Msg.ToProgressEvent. Wire format is newline-delimited JSON of the flat Msg
 * envelope (see types.ts); field names are the Go json tags verbatim.
 */
import {
  Msg, MsgType, ProgressEvent, HumanRequest,
  TypeNewConversation, TypeAttach, TypeSetPlanMode, TypeUserTurn,
  TypeSessionStop, TypeSessionDelete, TypeSessionRename, TypeProcessShow,
  TypeProcessControl, TypeProcessSend, TypeProcessUpdate, TypeToolCall, TypeToolDelete,
  TypeToolVersions, TypeToolRestore, TypeWorkflowStop, TypeWorkflowFail,
  TypePluginCall, TypeGoalCreate, TypeGoalDelete, TypeGoalSetStatus, TypeGoalUpdate,
  TypeSessionHistory, TypeSessionEvents, TypeWatch, TypeJournalFollow,
  TypeTurnCancel, TypeStatus, TypeBackup, TypeWorkspace, TypeDatabase,
  TypePluginsList, TypeSessionsList,
  TypeProcessList, TypeBoardList, TypeBoardGet, TypeBoardCreate,
  TypeBoardUpdate, TypeBoardDelete, TypeRolesList, TypeAgentList,
  TypeAgentGet, TypeAgentCreate, TypeAgentUpdate, TypeAgentDelete,
  TypeAgentRun, TypeAgentExport, TypeAgentImport, TypeAgentApprove,
  TypeAgentLoopGet, TypeAgentLoopAdopt, TypeAgentLoopRollback, TypeAgentLoopWrite,
  TypeAgentWorkerRegister, TypeWorkerEvent, TypeWorkerResult,
  TypeWorkerToken, TypeWorkerTokenValidate, TypeWorkerAsk, TypeIndexTurn,
  TypeSupervisorEvent, TypeWasmTools, TypeConversationID, TypeOK,
  TypeResponse, TypeDone, TypeError, TypeHistoryUser, TypeHistoryError,
  TypeSetName, TypeSetInstanceName, TypeToolStart, TypeToolEnd,
  TypeContextUpdate, TypeResponseChunk, TypeThinkingChunk, TypeThinking,
  TypeSubAgentStart, TypeSubAgentEnd, TypeStage, TypePlanStart,
  TypePlanEnd, TypeNotice, TypeHumanInputRequired, TypeHumanInputAnswer,
  TypeGrantsDecide, TypeWorkerTask, TypeWorkerAnswer, TypeConfig,
  TypeSelfModel, TypeContext, TypeListGoals, TypeListWorkflows,
  TypeListNotifications, TypeListTools, TypeListSkills, TypeSkillGet,
  TypeSkillCreate, TypeSkillUpdate, TypeSkillDelete, TypeMemoryList,
  TypeMemoryGet, TypeMemorySet, TypeMemoryDelete, TypeToolsList,
  TypeToolsReload, TypeGrantsList, TypeListHumanRequests,
  AgentDefinition, AgentImportRequest, WorkspaceArgs, DatabaseArgs,
  BackupWorkspace,
} from "./types.js";

// --- Client → daemon request constructors ---

/** Builds a request consisting of only a Type field. */
export function newQueryMsg(msgType: MsgType): Msg {
  return { type: msgType };
}

export function newAttachMsg(agentID: string): Msg {
  return { type: TypeAttach, agent_id: agentID };
}

export function newContextMsg(agentID: string): Msg {
  return { type: TypeContext, agent_id: agentID };
}

export function newUserTurnMsg(agentID: string, text: string): Msg {
  return { type: TypeUserTurn, agent_id: agentID, text };
}

export function newWorkflowStopMsg(id: string): Msg {
  return { type: TypeWorkflowStop, text: id };
}

export function newWorkflowFailMsg(text: string): Msg {
  return { type: TypeWorkflowFail, text };
}

export function newSessionRenameMsg(agentID: string, name: string): Msg {
  return { type: TypeSessionRename, agent_id: agentID, name };
}

export function newSessionStopMsg(agentID: string, all: boolean): Msg {
  if (all) return { type: TypeSessionStop, text: "--all" };
  return { type: TypeSessionStop, agent_id: agentID };
}

export function newSessionDeleteMsg(agentID: string): Msg {
  return { type: TypeSessionDelete, agent_id: agentID };
}

export function newSessionsListMsg(): Msg {
  return { type: TypeSessionsList };
}

export function newProcessShowMsg(id: string, n: number): Msg {
  return { type: TypeProcessShow, agent_id: id, limit: n };
}

export function newToolVersionsMsg(name: string): Msg {
  return { type: TypeToolVersions, tool_name: name };
}

export function newToolRestoreMsg(name: string, version: number): Msg {
  return { type: TypeToolRestore, tool_name: name, text: String(version) };
}

export function newToolDeleteMsg(name: string): Msg {
  return { type: TypeToolDelete, tool_name: name };
}

export function newProcessControlMsg(id: string, action: string): Msg {
  return { type: TypeProcessControl, agent_id: id, text: action };
}

export function newProcessUpdateMsg(id: string, patch: string): Msg {
  return { type: TypeProcessUpdate, agent_id: id, text: patch };
}
export function newProcessSendMsg(id: string, text: string): Msg {
  return { type: TypeProcessSend, agent_id: id, text };
}

export function newProcessListMsg(): Msg {
  return { type: TypeProcessList };
}

export function newBoardListMsg(status: string): Msg {
  return { type: TypeBoardList, text: status };
}
export function newBoardGetMsg(id: string): Msg {
  return { type: TypeBoardGet, id };
}
export function newBoardCreateMsg(title: string, spec: string, role: string, priority: number, postedBy: string, agentID = ""): Msg {
  // agent_id names the agent's board the task is posted to (§6: boards are
  // agent-owned); "" posts to the default agent's board.
  const payload: Record<string, unknown> = { title, spec, role, priority, posted_by: postedBy };
  if (agentID !== "") {
    payload["agent_id"] = agentID;
  }
  return { type: TypeBoardCreate, text: JSON.stringify(payload) };
}
export function newBoardUpdateMsg(id: string, patch: Record<string, unknown>): Msg {
  return { type: TypeBoardUpdate, id, text: JSON.stringify(patch) };
}
export function newBoardDeleteMsg(id: string): Msg {
  return { type: TypeBoardDelete, id };
}

export function newAgentListMsg(): Msg { return { type: TypeAgentList }; }
export function newAgentGetMsg(id: string): Msg { return { type: TypeAgentGet, id }; }
export function newAgentDeleteMsg(id: string): Msg { return { type: TypeAgentDelete, id }; }
export function newAgentRunMsg(id: string, interactive: boolean): Msg {
  return { type: TypeAgentRun, id, interactive };
}

export function newAgentCreateMsg(def: AgentDefinition): Msg {
  return { type: TypeAgentCreate, text: JSON.stringify(def) };
}

export function newAgentUpdateMsg(id: string, patch: Record<string, unknown>): Msg {
  return { type: TypeAgentUpdate, id, text: JSON.stringify(patch) };
}

export function newAgentExportMsg(id: string): Msg {
  return { type: TypeAgentExport, id };
}
export function newAgentApproveMsg(id: string): Msg {
  return { type: TypeAgentApprove, id };
}

// Agent loop blobs (adr/agent-db-consolidation.md §2): the blob rides the
// adopt message as base64 in text; get and rollback address the agent by id.
export function newAgentLoopGetMsg(id: string): Msg {
  return { type: TypeAgentLoopGet, id };
}
export function newAgentLoopAdoptMsg(id: string, blob: string): Msg {
  return { type: TypeAgentLoopAdopt, id, text: blob };
}
export function newAgentLoopRollbackMsg(id: string): Msg {
  return { type: TypeAgentLoopRollback, id };
}
export function newAgentLoopWriteMsg(id: string, loop: string): Msg {
  return { type: TypeAgentLoopWrite, id, text: loop };
}

export function newAgentWorkerRegisterMsg(agentID: string, role: string, parentID: string, pid: number): Msg {
  return { type: TypeAgentWorkerRegister, agent_id: agentID, role, parent_id: parentID, pid };
}

export function newWorkerTaskMsg(agentID: string, taskID: string, system: string, task: string, role: string): Msg {
  return { type: TypeWorkerTask, agent_id: agentID, id: taskID, system, text: task, role };
}

export function newWorkerEventMsg(ev: Msg): Msg {
  return { type: TypeWorkerEvent, event: ev };
}

export function newWorkerResultMsg(agentID: string, taskID: string, result: string, status: string): Msg {
  return { type: TypeWorkerResult, agent_id: agentID, id: taskID, text: result, status };
}

export function newWorkerTokenMsg(agentID: string, role: string, ttlSeconds: number): Msg {
  return { type: TypeWorkerToken, agent_id: agentID, role, timeout_seconds: ttlSeconds };
}

export function newWorkerTokenValidateMsg(raw: string): Msg {
  return { type: TypeWorkerTokenValidate, text: raw };
}

export function newWorkerAskMsg(question: string, options: string[], parentID: string): Msg {
  return { type: TypeWorkerAsk, question, options, parent_id: parentID };
}

export function newWorkerAnswerMsg(requestID: string, answer: string): Msg {
  return { type: TypeWorkerAnswer, request_id: requestID, answer };
}

export function newIndexTurnMsg(agentID: string, payload: unknown): Msg {
  return { type: TypeIndexTurn, agent_id: agentID, text: JSON.stringify(payload) };
}

export function newSupervisorEventMsg(seq: number, agentID: string, kind: string, payload: string): Msg {
  return {
    type: TypeSupervisorEvent,
    agent_id: agentID,
    after: seq,
    text: JSON.stringify({ kind, payload }),
  };
}

export function newAgentImportMsg(tarBytes: Uint8Array): Msg {
  const tar_base64 = Buffer.from(tarBytes).toString("base64");
  return { type: TypeAgentImport, text: JSON.stringify({ tar_base64 } as AgentImportRequest) };
}

export function newRolesListMsg(): Msg {
  return { type: TypeRolesList };
}

export function newToolCallMsg(tool: string, args: unknown, liveState: boolean): Msg {
  const m: Msg = { type: TypeToolCall, tool_name: tool, tool_input: args };
  if (liveState) m.text = "--live-state";
  return m;
}

export function newPluginCallMsg(tool: string, args: unknown): Msg {
  return { type: TypePluginCall, tool_name: tool, tool_input: args };
}

export function newToolCallTokenMsg(tool: string, args: unknown, token: string): Msg {
  return { type: TypeToolCall, tool_name: tool, tool_input: args, token };
}

export function newGoalCreateMsg(description: string, parentID: string, schedule: string, role: string): Msg {
  return { type: TypeGoalCreate, text: description, id: parentID, schedule, role };
}

export function newGoalDeleteMsg(id: string): Msg {
  return { type: TypeGoalDelete, text: id };
}

export function newGoalSetStatusMsg(id: string, status: string): Msg {
  return { type: TypeGoalSetStatus, id, text: status };
}

export function newGoalUpdateMsg(id: string, description: string, schedule: string, role: string): Msg {
  return { type: TypeGoalUpdate, id, text: description, schedule, role };
}

export function newSessionHistoryMsg(agentID: string): Msg {
  return { type: TypeSessionHistory, agent_id: agentID };
}

export function newSessionEventsMsg(agentID: string, turn: number): Msg {
  return { type: TypeSessionEvents, agent_id: agentID, turn };
}

export function newWatchMsg(agentID: string): Msg {
  return { type: TypeWatch, agent_id: agentID };
}

export function newTurnCancelMsg(agentID: string): Msg {
  return { type: TypeTurnCancel, agent_id: agentID };
}

export function newJournalFollowMsg(after: number, tail: number): Msg {
  return { type: TypeJournalFollow, after, limit: tail };
}

// --- Daemon → client response constructors ---

export function newWasmToolsMsg(op: string, hash: string, input: string): Msg {
  return { type: TypeWasmTools, text: JSON.stringify({ op, hash, input }) };
}

export function newErrorMsg(text: string): Msg {
  return { type: TypeError, text };
}

export function newAgentErrorMsg(agentID: string, text: string): Msg {
  return { type: TypeError, agent_id: agentID, text };
}

export function newConversationIDMsg(id: string): Msg {
  return { type: TypeConversationID, id };
}

export function newOKMsg(agentID: string, name: string): Msg {
  return { type: TypeOK, agent_id: agentID, name };
}

export function newOKMsgWithReplay(agentID: string, name: string, replay: Msg[], pendingResponse: string): Msg {
  return {
    type: TypeOK,
    agent_id: agentID,
    name,
    replay_events: replay,
    pending_response: pendingResponse,
  };
}

export function newHistoryUserMsg(agentID: string, text: string): Msg {
  return { type: TypeHistoryUser, agent_id: agentID, text };
}

export function newHistoryErrorMsg(agentID: string, text: string): Msg {
  return { type: TypeHistoryError, agent_id: agentID, text };
}

export function newTextMsg(msgType: MsgType, text: string): Msg {
  return { type: msgType, text };
}

export function newSetNameMsg(agentID: string, name: string): Msg {
  return { type: TypeSetName, agent_id: agentID, name };
}

export function newSetInstanceNameMsg(name: string): Msg {
  return { type: TypeSetInstanceName, instance_name: name };
}

export function newResponseMsg(agentID: string, text: string): Msg {
  return { type: TypeResponse, agent_id: agentID, text };
}

export function newDoneMsg(agentID: string): Msg {
  return { type: TypeDone, agent_id: agentID };
}

// --- Streaming progress constructors (session worker) ---

export function newToolStartMsg(agentID: string, toolName: string, toolDisplayName: string, backend: string, toolInput: unknown): Msg {
  return {
    type: TypeToolStart,
    agent_id: agentID,
    tool_name: toolName,
    tool_display_name: toolDisplayName,
    backend,
    tool_input: toolInput,
    ts: Date.now(),
  };
}

export function newToolEndMsg(agentID: string, toolName: string, toolDisplayName: string, backend: string, toolInput: unknown, toolOutput: string): Msg {
  return {
    type: TypeToolEnd,
    agent_id: agentID,
    tool_name: toolName,
    tool_display_name: toolDisplayName,
    backend,
    tool_input: toolInput,
    tool_output: toolOutput,
    ts: Date.now(),
  };
}

export function newContextUpdateMsg(agentID: string, used: number, budget: number): Msg {
  return { type: TypeContextUpdate, agent_id: agentID, context_used: used, context_budget: budget };
}

export function newResponseChunkMsg(agentID: string, text: string): Msg {
  return { type: TypeResponseChunk, agent_id: agentID, text, ts: Date.now() };
}

export function newThinkingChunkMsg(agentID: string, text: string): Msg {
  return { type: TypeThinkingChunk, agent_id: agentID, text, ts: Date.now() };
}

export function newSubAgentStartMsg(agentID: string, subAgentID: string, task: string, role: string): Msg {
  return { type: TypeSubAgentStart, agent_id: agentID, sub_agent_id: subAgentID, text: task, role, ts: Date.now() };
}

export function newSubAgentEndMsg(agentID: string, subAgentID: string, task: string, status: string, role: string): Msg {
  return { type: TypeSubAgentEnd, agent_id: agentID, sub_agent_id: subAgentID, text: task, status, role, ts: Date.now() };
}

export function newHumanInputRequiredMsg(agentID: string, requestID: string, question: string, options: string[], timeoutSeconds: number, origin: string): Msg {
  // Go's Origin carries json:"origin,omitempty": an empty origin is omitted
  // from the wire form entirely, not serialized as "origin":"".
  const m: Msg = {
    type: TypeHumanInputRequired,
    agent_id: agentID,
    request_id: requestID,
    question,
    options,
    timeout_seconds: timeoutSeconds,
    ts: Date.now(),
  };
  if (origin !== "") {
    m.origin = origin;
  }
  return m;
}

export function newHumanInputAnswerMsg(agentID: string, requestID: string, answer: string): Msg {
  return { type: TypeHumanInputAnswer, agent_id: agentID, request_id: requestID, answer };
}

export function newGrantsDecideMsg(id: string, action: string, agentID = ""): Msg {
  // agent_id names the agent for the per-agent actions (§7a: workspace grant,
  // deny, revoke); "" decides a capability request by id.
  return { type: TypeGrantsDecide, request_id: id, text: action, agent_id: agentID };
}

export function newThinkingMsg(agentID: string, llmCallN: number, think: boolean): Msg {
  return { type: TypeThinking, agent_id: agentID, llm_call_n: llmCallN, think };
}

export function newPlanStartMsg(agentID: string): Msg {
  return { type: TypePlanStart, agent_id: agentID, ts: Date.now() };
}

export function newStageMsg(agentID: string, label: string): Msg {
  return { type: TypeStage, agent_id: agentID, text: label, ts: Date.now() };
}

export function newPlanEndMsg(agentID: string): Msg {
  return { type: TypePlanEnd, agent_id: agentID, ts: Date.now() };
}

export function newNoticeMsg(agentID: string, text: string): Msg {
  return { type: TypeNotice, agent_id: agentID, text, ts: Date.now() };
}

export function newSetPlanModeMsg(agentID: string, mode: string): Msg {
  return { type: TypeSetPlanMode, agent_id: agentID, text: mode };
}

// --- Payload-carrying constructors ---

export function newBackupMsg(withWorkspace: boolean): Msg {
  const m: Msg = { type: TypeBackup };
  if (withWorkspace) m.text = BackupWorkspace;
  return m;
}

export function newWorkspaceMsg(action: string, args: WorkspaceArgs): Msg {
  return { type: TypeWorkspace, text: action, tool_input: args };
}

export function newDatabaseMsg(action: string, args: DatabaseArgs): Msg {
  return { type: TypeDatabase, text: action, tool_input: args };
}

export function newMemoryGetMsg(key: string): Msg {
  return { type: TypeMemoryGet, text: key };
}

export function newMemorySetMsg(key: string, value: string): Msg {
  return { type: TypeMemorySet, text: JSON.stringify({ key, value }) };
}

export function newMemoryDeleteMsg(key: string): Msg {
  return { type: TypeMemoryDelete, text: key };
}

export function newSkillGetMsg(name: string): Msg {
  return { type: TypeSkillGet, text: name };
}

export function newSkillCreateMsg(name: string, description: string, tags: string[], content: string): Msg {
  return { type: TypeSkillCreate, text: JSON.stringify({ name, description, tags, content }) };
}

export function newSkillUpdateMsg(name: string, patch: Record<string, unknown>): Msg {
  return { type: TypeSkillUpdate, id: name, text: JSON.stringify(patch) };
}

export function newSkillDeleteMsg(name: string): Msg {
  return { type: TypeSkillDelete, id: name };
}

/**
 * Converts a streaming Msg into a ProgressEvent for a client.
 * ok is false for message types that aren't progress events.
 */
export function toProgressEvent(m: Msg): { event: ProgressEvent; ok: boolean } {
  switch (m.type) {
    case TypeToolStart:
    case TypeToolEnd: {
      const at = m.ts && m.ts > 0 ? new Date(m.ts) : new Date();
      return {
        event: {
          type: m.type,
          toolName: m.tool_name,
          toolDisplayName: m.tool_display_name,
          toolInput: m.tool_input,
          toolOutput: m.tool_output,
          backend: m.backend,
          subAgentId: m.sub_agent_id,
          role: m.role,
          at,
        },
        ok: true,
      };
    }
    case TypeContextUpdate:
      return {
        event: { type: m.type, contextUsed: m.context_used, contextBudget: m.context_budget },
        ok: true,
      };
    case TypeResponseChunk:
    case TypeThinkingChunk:
      return { event: { type: m.type, text: m.text }, ok: true };
    case TypeSetName:
      return { event: { type: m.type, text: m.name }, ok: true };
    case TypeSetInstanceName:
      return { event: { type: m.type, text: m.instance_name }, ok: true };
    case TypeSubAgentStart:
    case TypeSubAgentEnd: {
      const at = m.ts && m.ts > 0 ? new Date(m.ts) : new Date();
      return {
        event: {
          type: m.type,
          subAgentId: m.sub_agent_id,
          text: m.text,
          status: m.status,
          role: m.role,
          at,
        },
        ok: true,
      };
    }
    case TypeThinking:
      return { event: { type: m.type, llmCallN: m.llm_call_n, think: m.think }, ok: true };
    case TypePlanStart:
    case TypePlanEnd:
      return { event: { type: m.type }, ok: true };
    case TypeNotice:
    case TypeStage:
      return { event: { type: m.type, text: m.text }, ok: true };
    case TypeHumanInputRequired:
      return {
        event: {
          type: m.type,
          humanRequest: {
            requestId: m.request_id ?? "",
            question: m.question ?? "",
            options: m.options ?? [],
            timeoutSeconds: m.timeout_seconds ?? 0,
            origin: m.origin ?? "",
          } as HumanRequest,
        },
        ok: true,
      };
    default:
      return { event: { type: m.type }, ok: false };
  }
}
