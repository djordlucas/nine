/**
 * Port of validate.go: ValidateClient checks an inbound client message carries
 * what its type needs — presence, not meaning.
 */
import { Msg, MsgType } from "./types.js";
import {
  TypeAttach, TypeContext, TypeUserTurn, TypeSetPlanMode, TypeWorkflowStop,
  TypeWorkflowFail, TypeSessionStop, TypeSessionDelete, TypeSessionRename,
  TypeProcessShow, TypeProcessControl, TypeProcessSend, TypeProcessUpdate, TypeToolCall,
  TypeToolDelete, TypeToolVersions, TypeToolRestore, TypePluginCall,
  TypeHumanInputAnswer, TypeGrantsDecide, TypeGoalCreate,
  TypeGoalDelete, TypeGoalSetStatus, TypeSkillGet, TypeSkillCreate,
  TypeSkillUpdate, TypeSkillDelete, TypeMemoryGet, TypeMemorySet,
  TypeMemoryDelete, TypeWorkspace, TypeDatabase, TypeSessionHistory,
  TypeSessionEvents, TypeWatch, TypeTurnCancel, TypeAgentGet, TypeAgentCreate,
  TypeAgentUpdate, TypeAgentDelete, TypeAgentRun, TypeAgentExport,
  TypeAgentImport, TypeAgentApprove, TypeAgentLoopGet, TypeAgentLoopAdopt, TypeAgentLoopRollback,
  TypeAgentLoopWrite, TypeAgentWorkerRegister, TypeWorkerEvent,
  TypeWorkerResult, TypeWorkerToken, TypeWorkerTokenValidate, TypeWorkerAsk,
  TypeIndexTurn,
} from "./types.js";

interface FieldRule {
  name: string;
  get: (m: Msg) => string;
}

const needAgentID: FieldRule = { name: "agent_id", get: (m) => m.agent_id ?? "" };
const needText: FieldRule = { name: "text", get: (m) => m.text ?? "" };
const needToolName: FieldRule = { name: "tool_name", get: (m) => m.tool_name ?? "" };
const needRequestID: FieldRule = { name: "request_id", get: (m) => m.request_id ?? "" };
const needID: FieldRule = { name: "id", get: (m) => m.id ?? "" };
const needEvent: FieldRule = { name: "event", get: (m) => (m.event === undefined || m.event === null || m.event === "" ? "" : "event") };
const needQuestion: FieldRule = { name: "question", get: (m) => m.question ?? "" };
const needPid: FieldRule = { name: "pid", get: (m) => ((m.pid ?? 0) <= 0 ? "" : "pid") };

interface ClientMsgSpec {
  required: FieldRule[];
  satisfiedBy?: (m: Msg) => boolean;
  altDesc?: string;
}

const clientMsgSpecs: Map<MsgType, ClientMsgSpec> = new Map<MsgType, ClientMsgSpec>([
  [TypeAttach, { required: [needAgentID] }],
  [TypeContext, { required: [needAgentID] }],
  [TypeUserTurn, { required: [needAgentID, needText] }],
  [TypeSetPlanMode, { required: [needAgentID, needText] }],
  [TypeWorkflowStop, { required: [needText] }],
  [TypeWorkflowFail, { required: [needText] }],
  [TypeSessionStop, {
    required: [needAgentID],
    satisfiedBy: (m) => m.text === "--all",
    altDesc: 'text "--all"',
  }],
  [TypeSessionDelete, { required: [needAgentID] }],
  [TypeSessionRename, { required: [needAgentID] }],
  [TypeProcessShow, { required: [needAgentID] }],
  [TypeProcessControl, { required: [needAgentID, needText] }],
  [TypeProcessSend, { required: [needAgentID, needText] }],
  [TypeProcessUpdate, { required: [needAgentID, needText] }],
  [TypeToolCall, { required: [needToolName] }],
  [TypeToolDelete, { required: [needToolName] }],
  [TypeToolVersions, { required: [needToolName] }],
  [TypeToolRestore, { required: [needToolName, needText] }],
  [TypePluginCall, { required: [needToolName] }],
  [TypeHumanInputAnswer, { required: [needRequestID] }],
  [TypeGrantsDecide, {
    required: [needRequestID, needText],
    // The per-agent form (§7a: workspace grant/deny/revoke) names the agent
    // instead of a request id.
    satisfiedBy: (m) => (m.agent_id ?? "") !== "" && (m.text ?? "") !== "",
    altDesc: "agent_id with the action as text",
  }],
  [TypeGoalCreate, { required: [needText] }],
  [TypeGoalDelete, { required: [needText] }],
  [TypeGoalSetStatus, { required: [needID, needText] }],
  [TypeSkillGet, { required: [needText] }],
  [TypeSkillCreate, { required: [needText] }],
  [TypeSkillUpdate, { required: [needID, needText] }],
  [TypeSkillDelete, { required: [needID] }],
  [TypeMemoryGet, { required: [needText] }],
  [TypeMemorySet, { required: [needText] }],
  [TypeMemoryDelete, { required: [needText] }],
  [TypeWorkspace, { required: [needText] }],
  [TypeDatabase, { required: [needText] }],
  [TypeSessionHistory, { required: [needAgentID] }],
  [TypeSessionEvents, { required: [needAgentID] }],
  [TypeWatch, { required: [needAgentID] }],
  [TypeTurnCancel, { required: [needAgentID] }],
  [TypeAgentGet, { required: [needID] }],
  [TypeAgentCreate, { required: [needText] }],
  [TypeAgentUpdate, { required: [needID, needText] }],
  [TypeAgentDelete, { required: [needID] }],
  [TypeAgentRun, { required: [needID] }],
  [TypeAgentExport, { required: [needID] }],
  [TypeAgentImport, { required: [needText] }],
  [TypeAgentApprove, { required: [needID] }],
  [TypeAgentLoopGet, { required: [needID] }],
  [TypeAgentLoopAdopt, { required: [needID, needText] }],
  [TypeAgentLoopRollback, { required: [needID] }],
  [TypeAgentLoopWrite, { required: [needID, needText] }],
  [TypeAgentWorkerRegister, { required: [needAgentID, needPid] }],
  [TypeWorkerEvent, { required: [needEvent] }],
  [TypeWorkerResult, { required: [needID] }],
  [TypeWorkerToken, { required: [needAgentID] }],
  [TypeWorkerTokenValidate, { required: [needText] }],
  [TypeWorkerAsk, { required: [needQuestion] }],
  [TypeIndexTurn, { required: [needAgentID, needText] }],
] as [MsgType, ClientMsgSpec][]);

/** Checks an inbound client message carries what its type needs. */
export function validateClient(m: Msg): Error | null {
  const spec = clientMsgSpecs.get(m.type);
  if (!spec) return null;
  if (spec.satisfiedBy && spec.satisfiedBy(m)) return null;
  const missing: string[] = [];
  for (const r of spec.required) {
    if (r.get(m) === "") missing.push(r.name);
  }
  if (missing.length === 0) return null;
  if (spec.altDesc) {
    return new Error(`${m.type} requires ${missing.join(" and ")} (or ${spec.altDesc})`);
  }
  return new Error(`${m.type} requires ${missing.join(" and ")}`);
}

/** Lists the types carrying field requirements (keeps the map and ClientMsgTypes from drifting). */
export function specifiedClientMsgTypes(): MsgType[] {
  return [...clientMsgSpecs.keys()];
}
