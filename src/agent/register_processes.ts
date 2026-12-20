// Port of internal/agent/register_processes.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs } from "./workspace.js";

/**
 * ProcessControl is how a conversation works with processes
 * (adr/process-sessions.md §9). A live process is not request and response, so
 * it is never a callable tool; these five tools are the asynchronous surface
 * instead. A turn never waits on a process: the model sends, and the answer
 * comes back through what the process writes.
 */
export interface ProcessControl {
  /** ProcessList returns every process's state, trigger and budget use. */
  processList(): unknown | Promise<unknown>;
  /** ProcessShow returns one process with its recent activity, or an error naming an unknown id. */
  processShow(id: string): unknown | Promise<unknown>;
  /** ProcessSend gives the process a message as its next trigger, from agentID. It is refused when the process cannot take it now. */
  processSend(id: string, text: string, agentID: string): void | Promise<void>;
  /** ProcessStart and ProcessStop act as a model, under the start rule. */
  processStart(id: string): void | Promise<void>;
  processStop(id: string): void | Promise<void>;
}

/** ProcessToolNames are the process tools, in the order they are advertised. */
export const ProcessToolNames = ["process_list", "process_show", "process_send", "process_start", "process_stop"];

const processIDSchema = `{"type":"object","required":["id"],"properties":{"id":{"type":"string","description":"The process id, as process_list shows it."}}}`;

export const processToolDefs: llm.ToolDef[] = [
  {
    name: "process_list",
    displayName: "List Processes",
    description:
      "List the processes running in the background — goal sessions, standing agents, reflection, watchers, standing tools — with each one's state, trigger and budget use. Use it to see what runs between conversations. The process-management skill (skill_read) explains stopping versus removing, and each refusal.",
    input_schema: schema(`{"type":"object","properties":{}}`),
  },
  {
    name: "process_show",
    displayName: "Show Process",
    description:
      "Show one process in detail: its state and who stopped it, its trigger, session, goal and pipe, its budget use and when that resets, its last error, and its recent activity.",
    input_schema: schema(processIDSchema),
  },
  {
    name: "process_send",
    displayName: "Send to Process",
    description:
      "Send a message to a running live process; it receives it as its next trigger. It does not wait for an answer: the process answers through what it writes — files, memory, the notification feed. Refused when the process is stopped, busy, or a slice process with no session.",
    input_schema: schema(
      `{"type":"object","required":["id","text"],"properties":{"id":{"type":"string","description":"The process id, as process_list shows it."},"text":{"type":"string"}}}`,
    ),
  },
  {
    name: "process_start",
    displayName: "Start Process",
    description:
      "Start a stopped process. It runs under its own grants, role and budget, so starting it grants nothing new. Refused for a process the operator stopped, one its goal stopped (reactivate the goal instead), one paused by its budget until the budget resets, and at the running-process cap.",
    input_schema: schema(processIDSchema),
  },
  {
    name: "process_stop",
    displayName: "Stop Process",
    description:
      "Stop a process; it stays, stopped, and can be started again. A model may start it again later; one the operator stops only the operator can. To remove a process for good, remove its [[process]] block from nine.toml.",
    input_schema: schema(processIDSchema),
  },
];

/** ProcessToolDefs returns the process tools' definitions. */
export function ProcessToolDefs(): llm.ToolDef[] {
  return processToolDefs;
}

/**
 * RegisterProcessTools registers the process tools named in names into d for
 * agentID's loop; a tool the role does not grant is not registered at all.
 */
export function registerProcessTools(d: Dispatcher, pc: ProcessControl, agentID: string, names: string[]): void {
  try {
    d.handlers["process_list"] = async () => await processJSON(await pc.processList());
    d.handlers["process_show"] = async (_signal, args) => {
      const id = await processID("process_show", args);
      return await processJSON(await pc.processShow(id));
    };
    d.handlers["process_send"] = async (_signal, args) => {
      const req = decodeArgs<{ id: string; text: string }>(args);
      if (req === null) {
        throw new Error("process_send: json: cannot unmarshal value into Go value of type struct");
      }
      if ((req.id ?? "").trim() === "" || (req.text ?? "").trim() === "") {
        throw new Error("process_send: id and text are required");
      }
      await pc.processSend(req.id!, req.text!, agentID);
      return `Sent to process ${req.id}; it takes the message as its next trigger.`;
    };
    d.handlers["process_start"] = async (_signal, args) => {
      const id = await processID("process_start", args);
      await pc.processStart(id);
      return `Started process ${id}.`;
    };
    d.handlers["process_stop"] = async (_signal, args) => {
      const id = await processID("process_stop", args);
      await pc.processStop(id);
      return `Stopped process ${id}.`;
    };
  } finally {
    for (const name of ProcessToolNames) {
      if (!names.includes(name)) {
        delete d.handlers[name];
      }
    }
  }
}

async function processID(tool: string, args: unknown): Promise<string> {
  const req = decodeArgs<{ id: string }>(args);
  if (req === null) {
    throw new Error(`${tool}: json: cannot unmarshal value into Go value of type struct`);
  }
  if ((req.id ?? "").trim() === "") {
    throw new Error(`${tool}: id is required`);
  }
  return req.id!;
}

async function processJSON(v: unknown): Promise<string> {
  return JSON.stringify(v);
}

