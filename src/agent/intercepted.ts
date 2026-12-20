// Port of internal/agent/intercepted.go.

import type * as llm from "../llm/index.js";
import { memoryToolDefs } from "./register_memory.js";
import { skillToolDefs } from "./register_skills.js";
import { docsToolDefs } from "./register_docs.js";
import { subAgentToolDefs } from "./register_subagents.js";
import { workflowToolDefs } from "./register_workflow.js";
import { goalToolDefs } from "./register_goals.js";
import { notifyToolDefs } from "./register_notify.js";
import { searchToolDefs } from "./register_search.js";
import { jobToolDefs } from "./register_jobs.js";
import { queuedToolDefs } from "./register_queued.js";
import { workspaceToolDefs } from "./workspace.js";
import { processToolDefs } from "./register_processes.js";
import { boardToolDefs } from "./register_board.js";
import { roleToolDefs } from "./register_roles.js";
import { sessionToolDefs } from "./register_sessions.js";
import { sqlToolDefs } from "./register_sql.js";
import { goRunToolDef } from "./register_gorun.js";
import { wasmRunToolDef } from "./register_wasmrun.js";

/**
 * InterceptedDefs are the tool definitions for core-intercepted tools.
 * The context builder includes these in every turn, exempt from relevance
 * filtering. Grouped by domain across register_memory.go, register_skills.go,
 * register_docs.go, register_subagents.go, register_workflow.go, and
 * register_goals.go.
 */
export const InterceptedDefs: llm.ToolDef[] = concatToolDefs(
  memoryToolDefs,
  skillToolDefs,
  docsToolDefs,
  subAgentToolDefs,
  workflowToolDefs,
  goalToolDefs,
  notifyToolDefs,
  searchToolDefs,
  jobToolDefs,
  queuedToolDefs,
  workspaceToolDefs,
  processToolDefs,
  boardToolDefs,
  roleToolDefs,
  sessionToolDefs,
  sqlToolDefs,
  [goRunToolDef, wasmRunToolDef],
);

function concatToolDefs(...groups: llm.ToolDef[][]): llm.ToolDef[] {
  const all: llm.ToolDef[] = [];
  for (const g of groups) {
    all.push(...g);
  }
  return all;
}
