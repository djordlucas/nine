/**
 * Port of request.go: each request a client can send has its own struct with
 * only the fields that request carries. The wire is unchanged — a Request
 * marshals to exactly the flat Msg it came from.
 */
import { Msg, MsgType } from "./types.js";
import { validateClient } from "./validate.js";
import {
  TypeNewConversation, TypeAttach, TypeUserTurn, TypeSetPlanMode, TypeContext,
  TypeSessionStop, TypeSessionDelete, TypeSessionRename, TypeProcessShow,
  TypeProcessControl, TypeProcessSend, TypeProcessUpdate, TypeBoardList, TypeBoardGet,
  TypeBoardCreate, TypeBoardUpdate, TypeBoardDelete,
  TypeAgentList, TypeAgentGet, TypeAgentCreate, TypeAgentUpdate,
  TypeAgentDelete, TypeAgentRun, TypeAgentExport, TypeAgentImport,
  TypeAgentApprove, TypeAgentLoopGet, TypeAgentLoopAdopt, TypeAgentLoopRollback,
  TypeAgentLoopWrite, TypeAgentWorkerRegister, TypeWorkerEvent, TypeWorkerResult,
  TypeWorkerToken, TypeWorkerTokenValidate, TypeWorkerAsk, TypeIndexTurn,
  TypeSupervisorEvent, TypeRolesList, TypeToolCall, TypeToolDelete,
  TypeWasmTools, TypeToolVersions, TypeToolRestore, TypeWorkflowStop,
  TypeWorkflowFail, TypeListNotifications, TypePluginCall,
  TypeHumanInputAnswer, TypeGrantsDecide, TypeGoalCreate, TypeGoalDelete,
  TypeGoalSetStatus, TypeGoalUpdate, TypeSkillGet, TypeSkillCreate, TypeSkillUpdate,
  TypeSkillDelete, TypeMemoryGet, TypeMemorySet, TypeMemoryDelete, TypeBackup,
  TypeWorkspace, TypeDatabase, TypeSessionHistory, TypeSessionEvents,
  TypeWatch, TypeJournalFollow, TypeTurnCancel, TypeStatus, TypeConfig,
  TypeSelfModel, TypeMemoryList, TypeListGoals, TypeListWorkflows,
  TypeListTools, TypePluginsList, TypeToolsList,
  TypeToolsReload, TypeSessionsList, TypeProcessList, TypeGrantsList,
  TypeListSkills, TypeListHumanRequests, BackupWorkspace,
} from "./types.js";

/** A decoded client→daemon message. */
export interface Request {
  /** Reports the wire type this request decodes from. */
  requestType(): MsgType;
}

export interface NewConversationReq extends Request {
  interactive: boolean;
  role: string;
}
export interface AttachReq extends Request { agentID: string }
export interface UserTurnReq extends Request { agentID: string; text: string; forceThink: boolean }
export interface SetPlanModeReq extends Request { agentID: string; mode: string }
export interface ContextReq extends Request { agentID: string }
export interface SessionStopReq extends Request { agentID: string; all: boolean }
export interface SessionDeleteReq extends Request { agentID: string }
export interface SessionRenameReq extends Request { agentID: string; name: string }
export interface ProcessShowReq extends Request { id: string; limit: number }
export interface ProcessControlReq extends Request { id: string; action: string }
export interface ProcessSendReq extends Request { id: string; text: string }
export interface ProcessUpdateReq extends Request { id: string; patch: unknown }
export interface RolesListReq extends Request {}
export interface BoardListReq extends Request { status: string }
export interface BoardGetReq extends Request { id: string }
export interface BoardCreateReq extends Request { title: string; spec: string; role: string; priority: number; postedBy: string; agentID?: string }
export interface BoardUpdateReq extends Request { id: string; patch: Record<string, unknown> }
export interface BoardDeleteReq extends Request { id: string }
export interface AgentListReq extends Request {}
export interface AgentGetReq extends Request { id: string }
export interface AgentCreateReq extends Request { definition: unknown }
export interface AgentUpdateReq extends Request { id: string; patch: unknown }
export interface AgentDeleteReq extends Request { id: string }
export interface AgentRunReq extends Request { id: string; interactive: boolean }
export interface AgentExportReq extends Request { id: string }
export interface AgentImportReq extends Request { bundle: unknown }
export interface AgentApproveReq extends Request { id: string }
export interface AgentLoopGetReq extends Request { id: string }
export interface AgentLoopAdoptReq extends Request { id: string; blob: unknown }
export interface AgentLoopRollbackReq extends Request { id: string }
export interface AgentLoopWriteReq extends Request { id: string; loop: unknown }
export interface AgentWorkerRegisterReq extends Request { agentID: string; role: string; parentID: string; pid: number }
export interface WorkerEventReq extends Request { event: unknown }
export interface WorkerResultReq extends Request { agentID: string; taskID: string; result: string; status: string }
export interface WorkerTokenReq extends Request { agentID: string; role: string; ttl: number }
export interface WorkerTokenValidateReq extends Request { token: string }
export interface WorkerAskReq extends Request { question: string; options: string[]; parentID: string }
export interface IndexTurnReq extends Request { agentID: string; payload: unknown; token: string }
export interface SupervisorEventReq extends Request { seq: number; agentID: string; kind: string; payload: string }
export interface ToolDeleteReq extends Request { tool: string }
export interface WasmToolsReq extends Request { op: string; hash: string; input: string }
export interface ToolVersionsReq extends Request { tool: string }
export interface ToolRestoreReq extends Request { tool: string; version: string }
export interface ToolCallReq extends Request { tool: string; args: unknown; liveState: boolean; token: string }
export interface WorkflowStopReq extends Request { id: string }
export interface WorkflowFailReq extends Request { id: string; all: boolean }
export interface ListNotificationsReq extends Request { all: boolean }
export interface PluginCallReq extends Request { tool: string; args: unknown }
export interface HumanAnswerReq extends Request { agentID: string; requestID: string; answer: string }
export interface GrantsDecideReq extends Request { id: string; action: string; agentID?: string }
export interface GoalCreateReq extends Request { description: string; parentID: string; schedule: string; role: string }
export interface GoalDeleteReq extends Request { id: string }
export interface BackupReq extends Request { workspace: boolean }
export interface WorkspaceReq extends Request { action: string; args: unknown }
export interface DatabaseReq extends Request { action: string; args: unknown }
export interface SkillGetReq extends Request { name: string }
export interface SkillCreateReq extends Request { name: string; description: string; tags: string[]; content: string }
export interface SkillUpdateReq extends Request { id: string; patch: Record<string, unknown> }
export interface SkillDeleteReq extends Request { id: string }
export interface MemoryGetReq extends Request { key: string }
export interface MemorySetReq extends Request { key: string; value: string }
export interface MemoryDeleteReq extends Request { key: string }
export interface GoalSetStatusReq extends Request { id: string; status: string }
export interface GoalUpdateReq extends Request { id: string; description: string; schedule: string; role: string }
export interface SessionHistoryReq extends Request { agentID: string }
export interface SessionEventsReq extends Request { agentID: string; turn: number }
export interface WatchReq extends Request { agentID: string }
export interface TurnCancelReq extends Request { agentID: string }
export interface JournalFollowReq extends Request { after: number; tail: number }
export interface QueryReq extends Request { kind: MsgType }

function req<T extends Request>(type: MsgType, fields: Omit<T, "requestType">): T {
  return { ...fields, requestType: () => type } as T;
}

const queryKinds: Set<MsgType> = new Set([
  TypeStatus, TypeConfig, TypeSelfModel, TypeMemoryList, TypeListGoals,
  TypeListWorkflows, TypeListTools, TypePluginsList,
  TypeToolsList, TypeToolsReload, TypeSessionsList, TypeProcessList,
  TypeGrantsList, TypeListSkills, TypeListHumanRequests,
]);

/**
 * Turns a wire message into the typed request it represents. Runs
 * ValidateClient first, so a handler never receives a request missing a
 * field its type requires.
 */
export function decodeRequest(m: Msg): Request {
  const verr = validateClient(m);
  if (verr) throw verr;
  if (queryKinds.has(m.type)) return req<QueryReq>(m.type, { kind: m.type });
  switch (m.type) {
    case TypeNewConversation:
      return req<NewConversationReq>(m.type, { interactive: m.interactive ?? false, role: m.role ?? "" });
    case TypeAttach:
      return req<AttachReq>(m.type, { agentID: m.agent_id ?? "" });
    case TypeUserTurn:
      return req<UserTurnReq>(m.type, { agentID: m.agent_id ?? "", text: m.text ?? "", forceThink: m.force_think ?? false });
    case TypeSetPlanMode:
      return req<SetPlanModeReq>(m.type, { agentID: m.agent_id ?? "", mode: m.text ?? "" });
    case TypeContext:
      return req<ContextReq>(m.type, { agentID: m.agent_id ?? "" });
    case TypeSessionStop:
      return req<SessionStopReq>(m.type, { agentID: m.agent_id ?? "", all: m.text === "--all" });
    case TypeSessionDelete:
      return req<SessionDeleteReq>(m.type, { agentID: m.agent_id ?? "" });
    case TypeSessionRename:
      return req<SessionRenameReq>(m.type, { agentID: m.agent_id ?? "", name: m.name ?? "" });
    case TypeProcessShow:
      return req<ProcessShowReq>(m.type, { id: m.agent_id ?? "", limit: m.limit ?? 0 });
    case TypeProcessControl:
      return req<ProcessControlReq>(m.type, { id: m.agent_id ?? "", action: m.text ?? "" });
    case TypeProcessUpdate:
      return req<ProcessUpdateReq>(m.type, { id: m.agent_id ?? "", patch: m.text ? JSON.parse(m.text) : undefined });
    case TypeProcessSend:
      return req<ProcessSendReq>(m.type, { id: m.agent_id ?? "", text: m.text ?? "" });
    case TypeBoardList:
      return req<BoardListReq>(m.type, { status: m.text ?? "" });
    case TypeBoardGet:
      return req<BoardGetReq>(m.type, { id: m.id ?? "" });
    case TypeBoardCreate: {
      const cs = JSON.parse(m.text ?? "{}") as { title?: string; spec?: string; role?: string; priority?: number; posted_by?: string; agent_id?: string };
      return req<BoardCreateReq>(m.type, { title: cs.title ?? "", spec: cs.spec ?? "", role: cs.role ?? "", priority: cs.priority ?? 0, postedBy: cs.posted_by ?? "", agentID: cs.agent_id ?? "" });
    }
    case TypeBoardUpdate:
      return req<BoardUpdateReq>(m.type, { id: m.id ?? "", patch: JSON.parse(m.text ?? "{}") });
    case TypeBoardDelete:
      return req<BoardDeleteReq>(m.type, { id: m.id ?? "" });
    case TypeAgentList:
      return req<AgentListReq>(m.type, {});
    case TypeAgentGet:
      return req<AgentGetReq>(m.type, { id: m.id ?? "" });
    case TypeAgentCreate:
      return req<AgentCreateReq>(m.type, { definition: m.text ? JSON.parse(m.text) : undefined });
    case TypeAgentUpdate:
      return req<AgentUpdateReq>(m.type, { id: m.id ?? "", patch: m.text ? JSON.parse(m.text) : undefined });
    case TypeAgentDelete:
      return req<AgentDeleteReq>(m.type, { id: m.id ?? "" });
    case TypeAgentRun:
      return req<AgentRunReq>(m.type, { id: m.id ?? "", interactive: m.interactive ?? false });
    case TypeAgentExport:
      return req<AgentExportReq>(m.type, { id: m.id ?? "" });
    case TypeAgentImport:
      return req<AgentImportReq>(m.type, { bundle: m.text ? JSON.parse(m.text) : undefined });
    case TypeAgentApprove:
      return req<AgentApproveReq>(m.type, { id: m.id ?? "" });
    case TypeAgentLoopGet:
      return req<AgentLoopGetReq>(m.type, { id: m.id ?? "" });
    case TypeAgentLoopAdopt:
      return req<AgentLoopAdoptReq>(m.type, { id: m.id ?? "", blob: m.text ? JSON.parse(m.text) : undefined });
    case TypeAgentLoopRollback:
      return req<AgentLoopRollbackReq>(m.type, { id: m.id ?? "" });
    case TypeAgentLoopWrite:
      return req<AgentLoopWriteReq>(m.type, { id: m.id ?? "", loop: m.text ? JSON.parse(m.text) : undefined });
    case TypeAgentWorkerRegister:
      return req<AgentWorkerRegisterReq>(m.type, { agentID: m.agent_id ?? "", role: m.role ?? "", parentID: m.parent_id ?? "", pid: m.pid ?? 0 });
    case TypeWorkerEvent:
      return req<WorkerEventReq>(m.type, { event: m.event });
    case TypeWorkerResult:
      return req<WorkerResultReq>(m.type, { agentID: m.agent_id ?? "", taskID: m.id ?? "", result: m.text ?? "", status: m.status ?? "" });
    case TypeWorkerToken:
      return req<WorkerTokenReq>(m.type, { agentID: m.agent_id ?? "", role: m.role ?? "", ttl: m.timeout_seconds ?? 0 });
    case TypeWorkerTokenValidate:
      return req<WorkerTokenValidateReq>(m.type, { token: m.text ?? "" });
    case TypeWorkerAsk:
      return req<WorkerAskReq>(m.type, { question: m.question ?? "", options: m.options ?? [], parentID: m.parent_id ?? "" });
    case TypeIndexTurn:
      return req<IndexTurnReq>(m.type, { agentID: m.agent_id ?? "", payload: m.text ? JSON.parse(m.text) : undefined, token: m.token ?? "" });
    case TypeSupervisorEvent: {
      let body: { kind?: string; payload?: string } = {};
      if (m.text) {
        body = JSON.parse(m.text);
        if (typeof body !== "object" || body === null) throw new Error("supervisor_event: bad body");
      }
      return req<SupervisorEventReq>(m.type, { seq: m.after ?? 0, agentID: m.agent_id ?? "", kind: body.kind ?? "", payload: body.payload ?? "" });
    }
    case TypeRolesList:
      return req<RolesListReq>(m.type, {});
    case TypeToolDelete:
      return req<ToolDeleteReq>(m.type, { tool: m.tool_name ?? "" });
    case TypeWasmTools: {
      const w = JSON.parse(m.text ?? "{}") as { op?: string; hash?: string; input?: string };
      if (typeof w !== "object" || w === null) throw new Error("bad wasm_tools request");
      return req<WasmToolsReq>(m.type, { op: w.op ?? "", hash: w.hash ?? "", input: w.input ?? "" });
    }
    case TypeToolVersions:
      return req<ToolVersionsReq>(m.type, { tool: m.tool_name ?? "" });
    case TypeToolRestore:
      return req<ToolRestoreReq>(m.type, { tool: m.tool_name ?? "", version: m.text ?? "" });
    case TypeToolCall:
      return req<ToolCallReq>(m.type, { tool: m.tool_name ?? "", args: m.tool_input, liveState: m.text === "--live-state", token: m.token ?? "" });
    case TypeWorkflowStop:
      return req<WorkflowStopReq>(m.type, { id: m.text ?? "" });
    case TypeWorkflowFail:
      if (m.text === "--all") return req<WorkflowFailReq>(m.type, { id: "", all: true });
      return req<WorkflowFailReq>(m.type, { id: m.text ?? "", all: false });
    case TypeListNotifications:
      return req<ListNotificationsReq>(m.type, { all: m.text === "--all" });
    case TypePluginCall:
      return req<PluginCallReq>(m.type, { tool: m.tool_name ?? "", args: m.tool_input });
    case TypeHumanInputAnswer:
      return req<HumanAnswerReq>(m.type, { agentID: m.agent_id ?? "", requestID: m.request_id ?? "", answer: m.answer ?? "" });
    case TypeGrantsDecide:
      return req<GrantsDecideReq>(m.type, { id: m.request_id ?? "", action: m.text ?? "", agentID: m.agent_id ?? "" });
    case TypeGoalCreate:
      return req<GoalCreateReq>(m.type, { description: m.text ?? "", parentID: m.id ?? "", schedule: m.schedule ?? "", role: m.role ?? "" });
    case TypeGoalDelete:
      return req<GoalDeleteReq>(m.type, { id: m.text ?? "" });
    case TypeGoalSetStatus:
      return req<GoalSetStatusReq>(m.type, { id: m.id ?? "", status: m.text ?? "" });
    case TypeGoalUpdate:
      return req<GoalUpdateReq>(m.type, { id: m.id ?? "", description: m.text ?? "", schedule: m.schedule ?? "", role: m.role ?? "" });
    case TypeSkillGet:
      return req<SkillGetReq>(m.type, { name: m.text ?? "" });
    case TypeSkillCreate: {
      const cs = JSON.parse(m.text ?? "{}") as Partial<SkillCreateReq>;
      return req<SkillCreateReq>(m.type, { name: cs.name ?? "", description: cs.description ?? "", tags: cs.tags ?? [], content: cs.content ?? "" });
    }
    case TypeSkillUpdate:
      return req<SkillUpdateReq>(m.type, { id: m.id ?? "", patch: JSON.parse(m.text ?? "{}") });
    case TypeSkillDelete:
      return req<SkillDeleteReq>(m.type, { id: m.id ?? "" });
    case TypeMemoryGet:
      return req<MemoryGetReq>(m.type, { key: m.text ?? "" });
    case TypeMemorySet: {
      const ms = JSON.parse(m.text ?? "{}") as { key?: string; value?: string };
      return req<MemorySetReq>(m.type, { key: ms.key ?? "", value: ms.value ?? "" });
    }
    case TypeMemoryDelete:
      return req<MemoryDeleteReq>(m.type, { key: m.text ?? "" });
    case TypeBackup:
      return req<BackupReq>(m.type, { workspace: m.text === BackupWorkspace });
    case TypeWorkspace:
      return req<WorkspaceReq>(m.type, { action: m.text ?? "", args: m.tool_input });
    case TypeDatabase:
      return req<DatabaseReq>(m.type, { action: m.text ?? "", args: m.tool_input });
    case TypeSessionHistory:
      return req<SessionHistoryReq>(m.type, { agentID: m.agent_id ?? "" });
    case TypeSessionEvents:
      return req<SessionEventsReq>(m.type, { agentID: m.agent_id ?? "", turn: m.turn ?? 0 });
    case TypeWatch:
      return req<WatchReq>(m.type, { agentID: m.agent_id ?? "" });
    case TypeJournalFollow:
      return req<JournalFollowReq>(m.type, { after: m.after ?? 0, tail: m.limit ?? 0 });
    case TypeTurnCancel:
      return req<TurnCancelReq>(m.type, { agentID: m.agent_id ?? "" });
    default:
      throw new Error(`unknown message type: ${m.type}`);
  }
}
