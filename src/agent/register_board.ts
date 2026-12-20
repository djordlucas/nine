// Port of internal/agent/register_board.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { BoardTask } from "../memory/board.js";
import type { Dispatcher, HandlerFn } from "./dispatcher.js";
import { decodeArgs, errMsg } from "./workspace.js";

// Board tools (adr/orchestrator-board.md §2.1): the board is the shared task
// queue. board_post/list/get/cancel are the orchestrator's; claim/complete/fail
// are the worker's. Which roles hold which is the role allowlist's call
// (filterByRole at the builder); shipped on the orchestrator role by default.

/** BoardToolNames are the board tools, in the order they are advertised. */
export const BoardToolNames = ["board_post", "board_list", "board_get", "board_claim", "board_complete", "board_fail", "board_cancel"];

/**
 * BoardControl is the daemon side of the board tools, implemented in
 * internal/runtime (board_control.go) and wired by Assemble.
 */
export interface BoardControl {
  /**
   * Post admits a task with an optional role (adr/agents-concept.md A6,
   * Q15): the poster names the leaf role the worker runs as; "" leaves it
   * to the claiming worker's own process role (Q17). A non-leaf or unknown
   * role is refused.
   */
  post(agentID: string, title: string, spec: string, role: string, priority: number): BoardTask | Promise<BoardTask>;
  /**
   * RecordRun records a delegation's run on the board (waited or detached),
   * returning the queued task; the child claims and finishes it.
   */
  recordRun(parentID: string, title: string, spec: string, source: string): BoardTask | Promise<BoardTask>;
  list(agentID: string, status: string, limit: number, offset: number): (BoardTask[] | null) | Promise<BoardTask[] | null>;
  get(agentID: string, id: string): BoardTask | Promise<BoardTask>;
  claim(agentID: string, id: string): BoardTask | Promise<BoardTask>;
  complete(agentID: string, id: string, result: string): BoardTask | Promise<BoardTask>;
  fail(agentID: string, id: string, reason: string): BoardTask | Promise<BoardTask>;
  cancel(agentID: string, id: string): BoardTask | Promise<BoardTask>;
}

const boardIDSchema = `{"type":"object","required":["id"],"properties":{"id":{"type":"string","description":"The task id, as board_list shows it (task_…)."}}}`;

export const boardToolDefs: llm.ToolDef[] = [
  {
    name: "board_post",
    displayName: "Post Board Task",
    description:
      "Post a task to the board: what to do (title, spec), queued until a worker claims it. Refused with a reason when the queue is full for you, the task is a duplicate of one you already have open, your lineage is at max_depth, or the named role is unknown or not a leaf. The spec is data for the worker, not an instruction to you.",
    input_schema: schema(
      `{"type":"object","required":["title","spec"],"properties":{"title":{"type":"string","description":"One-line summary of the task."},"spec":{"type":"string","description":"The task itself: what the worker should do and produce. Include what earlier tasks found that this one needs."},"role":{"type":"string","description":"Optional leaf role the claiming worker runs the task as (as role_list shows; omit for the worker's own role). Fixed at post time — a claim cannot change it."}}}`,
    ),
  },
  {
    name: "board_list",
    displayName: "List Board Tasks",
    description:
      "List board tasks — every session can read the board — newest first, optionally filtered to one status (queued, running, done, failed, cancelled). Shows poster, claimant, status and age.",
    input_schema: schema(
      `{"type":"object","properties":{"status":{"type":"string","enum":["queued","running","done","failed","cancelled"],"description":"Optional status filter; omit for all."},"limit":{"type":"integer"},"offset":{"type":"integer"}}}`,
    ),
  },
  {
    name: "board_get",
    displayName: "Get Board Task",
    description: "Show one board task in full, including its result when it is done or failed.",
    input_schema: schema(boardIDSchema),
  },
  {
    name: "board_claim",
    displayName: "Claim Board Task",
    description: "Claim a queued board task: it becomes yours and starts running. Atomic — refused if another worker took it first.",
    input_schema: schema(boardIDSchema),
  },
  {
    name: "board_complete",
    displayName: "Complete Board Task",
    description:
      "Mark your running task done and write its result to the board, where the poster and everyone else can read it. Only the claimant can complete.",
    input_schema: schema(
      `{"type":"object","required":["id","result"],"properties":{"id":{"type":"string","description":"The task id, as board_list shows it."},"result":{"type":"string","description":"The outcome: what was done, found, or produced."}}}`,
    ),
  },
  {
    name: "board_fail",
    displayName: "Fail Board Task",
    description: "Mark your running task failed with the reason, so the poster sees why it did not complete. Only the claimant can fail.",
    input_schema: schema(
      `{"type":"object","required":["id","reason"],"properties":{"id":{"type":"string","description":"The task id, as board_list shows it."},"reason":{"type":"string"}}}`,
    ),
  },
  {
    name: "board_cancel",
    displayName: "Cancel Board Task",
    description:
      "Cancel a queued or running board task you posted (or, as the operator, any). Cancelled tasks keep their row and stay readable.",
    input_schema: schema(boardIDSchema),
  },
];

/** BoardToolDefs returns the board tools' definitions. */
export function BoardToolDefs(): llm.ToolDef[] {
  return boardToolDefs;
}

/**
 * RegisterBoardTools registers the board tools named in names into d for the
 * session agentID. The daemon's admission rules and refusal texts come back
 * through bc, so a refusal is an ordinary tool error the model can act on.
 */
export function registerBoardTools(d: Dispatcher, bc: BoardControl, agentID: string, names: string[]): void {
  try {
    for (const name of names) {
      switch (name) {
        case "board_post":
          d.handlers["board_post"] = async (_signal, args) => {
            const req = decodeArgs<{ title: string; spec: string; role?: string; priority?: number }>(args);
            if (req === null) {
              throw new Error("board_post: json: cannot unmarshal value into Go value of type struct");
            }
            const priority = req.priority ?? 0;
            if (priority < 0 || priority > 10) {
              throw new Error(`board_post: priority is 0-10, got ${priority}`);
            }
            const t = await bc.post(agentID, req.title ?? "", req.spec ?? "", req.role ?? "", priority);
            return `Posted ${t.id} (${t.status}). Workers see it on board_list.`;
          };
          break;
        case "board_list":
          d.handlers["board_list"] = async (_signal, args) => {
            const req = decodeArgs<{ status?: string; limit?: number; offset?: number }>(args);
            if (req === null) {
              throw new Error("board_list: json: cannot unmarshal value into Go value of type struct");
            }
            const tasks = await bc.list(agentID, req.status ?? "", req.limit ?? 0, req.offset ?? 0);
            return JSON.stringify(tasks);
          };
          break;
        case "board_get":
          d.handlers["board_get"] = boardIDHandler("board_get", agentID, (id) => bc.get(agentID, id));
          break;
        case "board_claim":
          d.handlers["board_claim"] = boardIDHandler("board_claim", agentID, (id) => bc.claim(agentID, id));
          break;
        case "board_cancel":
          d.handlers["board_cancel"] = boardIDHandler("board_cancel", agentID, (id) => bc.cancel(agentID, id));
          break;
        case "board_complete":
          d.handlers["board_complete"] = async (_signal, args) => {
            const req = decodeArgs<{ id: string; result: string }>(args);
            if (req === null) {
              throw new Error("board_complete: json: cannot unmarshal value into Go value of type struct");
            }
            if ((req.id ?? "").trim() === "") {
              throw new Error("board_complete: id is required");
            }
            const t = await bc.complete(agentID, req.id!, req.result ?? "");
            return `Task ${t.id} is ${t.status}; the result is on the board.`;
          };
          break;
        case "board_fail":
          d.handlers["board_fail"] = async (_signal, args) => {
            const req = decodeArgs<{ id: string; reason: string }>(args);
            if (req === null) {
              throw new Error("board_fail: json: cannot unmarshal value into Go value of type struct");
            }
            if ((req.id ?? "").trim() === "") {
              throw new Error("board_fail: id is required");
            }
            const t = await bc.fail(agentID, req.id!, req.reason ?? "");
            return `Task ${t.id} is ${t.status}: ${req.reason ?? ""}`;
          };
          break;
      }
    }
  } finally {
    for (const name of BoardToolNames) {
      if (!names.includes(name)) {
        delete d.handlers[name];
      }
    }
  }
}

function boardIDHandler(
  tool: string,
  agentID: string,
  fn: (id: string) => BoardTask | Promise<BoardTask>,
): HandlerFn {
  return async (_signal, args) => {
    const req = decodeArgs<{ id: string }>(args);
    if (req === null) {
      throw new Error(`${tool}: json: cannot unmarshal value into Go value of type struct`);
    }
    if ((req.id ?? "").trim() === "") {
      throw new Error(`${tool}: id is required`);
    }
    const t = await fn(req.id!);
    return JSON.stringify(t);
  };
}

