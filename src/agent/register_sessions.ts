// Port of internal/agent/register_sessions.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs } from "./workspace.js";

// agent_stop (adr/orchestrator-board.md §2.4): force-stop a misbehaving
// worker's session mid-task. Operators could already end any session over the
// API; this puts the same stop in a model's hands, on the roles whose allowlist
// grants it (the orchestrator by default).

/** AgentStopName is the force-stop tool's name. */
export const AgentStopName = "agent_stop";

/** SessionControl stops a session by id. Implemented in internal/runtime over the daemon. */
export interface SessionControl {
  stop(callerID: string, id: string): void | Promise<void>;
}

const agentStopDef: llm.ToolDef = {
  name: AgentStopName,
  displayName: "Stop Agent",
  description:
    "Force-stop a running agent session (a worker sub-agent stuck in a loop, for example) by its id. The turn in flight is cancelled and the session ends; its transcript and journal are kept. Refused for an unknown id.",
  input_schema: schema(
    `{"type":"object","required":["id"],"properties":{"id":{"type":"string","description":"The session id to stop, as shown in sub_agent events or the conversation list."}}}`,
  ),
};

/** sessionToolDefs are the session control tools' definitions. */
export const sessionToolDefs: llm.ToolDef[] = [agentStopDef];

/** RegisterSessionTools registers agent_stop into d when the role grants it. */
export function registerSessionTools(d: Dispatcher, sc: SessionControl, callerID: string, names: string[]): void {
  try {
    if (!names.includes(AgentStopName)) {
      return;
    }
    d.handlers[AgentStopName] = async (_signal, args) => {
      const req = decodeArgs<{ id: string }>(args);
      if (req === null) {
        throw new Error(`${AgentStopName}: json: cannot unmarshal value into Go value of type struct`);
      }
      if ((req.id ?? "").trim() === "") {
        throw new Error(`${AgentStopName}: id is required`);
      }
      await sc.stop(callerID, req.id!);
      return `Stopped session ${req.id}.`;
    };
  } finally {
    if (!names.includes(AgentStopName)) {
      delete d.handlers[AgentStopName];
    }
  }
}
