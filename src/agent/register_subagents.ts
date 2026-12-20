// Port of internal/agent/register_subagents.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { SubAgentResult, SubAgentTask } from "./types.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs, errMsg } from "./workspace.js";

/**
 * DefaultRoleEnum is the fallback leaf-role list for the `role` field on
 * run_agent/run_agents (spec/contracts/roles.md R-ROLE.8), naming the built-in leaf
 * roles shipped in skills/roles/. A live daemon renders the real list — which
 * also covers operator- and agent-authored role skills — from the role
 * registry and passes it to subAgentDefs; this constant only serves storeless
 * callers (tests, builders with no memory store).
 */
export const DefaultRoleEnum =
  "One of: executor (default; full toolset), software-dev (implement/modify code: shell + files), sysadmin (operate the system: shell, files, http), report-writer (web research and writing; no shell), monitor (read-only: web, http GET, file reads, memory; no shell or writes), code-reviewer (read and judge code: file reads, search, diffs; no shell, no writes).";

/**
 * roleFieldDescription wraps a rendered leaf-role list in the guidance the
 * model needs to choose well. Empty roleEnum falls back to DefaultRoleEnum.
 */
function roleFieldDescription(roleEnum: string): string {
  if (roleEnum === "") {
    roleEnum = DefaultRoleEnum;
  }
  return (
    "Optional worker role for the sub-agent. " +
    roleEnum +
    " Pick the narrowest role that fits the task; omit for executor. Unknown roles fall back to executor."
  );
}

/**
 * SubAgentDefs returns the sub-agent tool definitions with roleEnum rendered
 * into the `role` field of run_agent. run_agents' tasks take the same roles and
 * say so rather than repeat the list: the two are advertised together, and the
 * list is the largest part of either schema (adr/deferred-tool-schemas.md §3.5).
 */
export function subAgentDefs(roleEnum: string): llm.ToolDef[] {
  // Marshal through JSON so any punctuation in a role description
  // (quotes, backslashes) cannot corrupt the surrounding schema.
  let desc: string;
  try {
    desc = JSON.stringify(roleFieldDescription(roleEnum));
  } catch {
    desc = `"Optional worker role for the sub-agent."`;
  }
  const roleProp = `"role":{"type":"string","description":` + desc + `}`;
  const sharedRoleProp = `"role":{"type":"string","description":"Optional worker role: one of run_agent's roles; omit for executor."}`;

  return [
    {
      name: "gap_report",
      displayName: "Gap Report",
      description:
        "Report a capability gap to the supervisor when no available tool can accomplish the task. The supervisor will attempt to resolve it autonomously.",
      input_schema: schema(
        `{"type":"object","required":["description"],"properties":{"description":{"type":"string","description":"What capability is missing and why"}}}`,
      ),
    },
    {
      name: "capability_request",
      displayName: "Request Capability",
      description:
        "Ask the operator for a capability the generated-tool ceiling refused when you wrote a tool. A human approves or denies it; after an approval, retry the write.",
      input_schema: schema(
        `{"type":"object","required":["capability","reason"],"properties":{` +
          `"capability":{"type":"string","enum":["fs.read","fs.write","net.http","env","state","sql"],"description":"As the refusal named it."},` +
          `"reason":{"type":"string","description":"What the tool does with it; the operator decides on this alone."},` +
          `"tool_name":{"type":"string"},` +
          `"params":{"type":"object","description":"The narrowest scope that works, e.g. {\\"allow_hosts\\":[\\"api.example.com\\"],\\"methods\\":[\\"GET\\"]} for net.http, {\\"env\\":[\\"TZ\\"]} for env."}` +
          `}}`,
      ),
    },
    {
      name: "run_agent",
      displayName: "Run Agent",
      description:
        "Spawn a sub-agent to execute a single self-contained task and return its final answer. Use this to isolate a focused piece of work or delegate a subtask. For multiple independent tasks at once, use run_agents. The run is recorded on the board; with wait=false the call returns at once with the board task id and the result is delivered to you when it finishes.",
      input_schema: schema(
        `{"type":"object","required":["task"],"properties":{"task":{"type":"string","description":"A clear, self-contained description of the task for the sub-agent."},"context":{"type":"string","description":"Optional background the sub-agent needs. Keep concise."},"wait":{"type":"boolean","description":"Default true: block until the sub-agent finishes and return its answer. false: return immediately with the board task id; the result arrives as a restricted turn when the task completes."},` +
          roleProp +
          `}}`,
      ),
    },
    {
      name: "run_agents",
      displayName: "Run Agents",
      description:
        "Spawn multiple sub-agents in parallel and wait for all results. Use this when tasks are independent and can run concurrently. Returns when all agents finish or the timeout expires.",
      input_schema: schema(
        `{"type":"object","required":["tasks"],"properties":{"tasks":{"type":"array","items":{"type":"object","required":["task"],"properties":{"task":{"type":"string","description":"Self-contained."},"context":{"type":"string"},` +
          sharedRoleProp +
          `}}},"timeout_seconds":{"type":"integer","description":"For the whole group; defaults to the daemon's task timeout. Agents still running then are cancelled."}}}`,
      ),
    },
  ];
}

/** subAgentToolDefs is the static default set folded into InterceptedDefs. */
export const subAgentToolDefs: llm.ToolDef[] = subAgentDefs("");

/**
 * CapabilityRequester records an agent's request for a capability the ceiling does
 * not permit. It returns the text the tool reports back to the model.
 *
 * It is deliberately not a grant path: the implementation inserts a pending row an
 * operator decides on, and has no way to confer anything. The agent writes the
 * code, the operator writes the grants.
 */
export type CapabilityRequester = (
  signal: AbortSignal | undefined,
  capability: string,
  reason: string,
  toolName: string,
  params: unknown,
) => Promise<string> | string;

/** RegisterCapabilityRequest registers the capability_request handler into d. */
export function registerCapabilityRequest(d: Dispatcher, request: CapabilityRequester): void {
  d.handlers["capability_request"] = async (signal, args) => {
    const req = decodeArgs<{ capability: string; reason: string; tool_name?: string; params?: unknown }>(args);
    if (req === null) {
      throw new Error("capability_request: json: cannot unmarshal value into Go value of type struct");
    }
    if ((req.capability ?? "") === "") {
      throw new Error("capability_request: capability is required");
    }
    if ((req.reason ?? "") === "") {
      throw new Error("capability_request: reason is required — a human reads it to decide");
    }
    return await request(signal, req.capability!, req.reason!, req.tool_name ?? "", req.params);
  };
}

/** RegisterGapReport registers the gap_report handler into d. post is called with the description whenever the agent reports a capability gap. */
export function registerGapReport(d: Dispatcher, post: (description: string) => void): void {
  d.handlers["gap_report"] = (_signal, args) => {
    const req = decodeArgs<{ description: string }>(args) ?? ({} as { description: string });
    post(req.description ?? "");
    return "gap reported to supervisor";
  };
}

/**
 * RegisterRunAgent registers the run_agent handler into d. fn receives the
 * request context, task description, optional extra context, and optional
 * role name (empty resolves to the default leaf role), and returns the
 * sub-agent's answer.
 */
export function registerRunAgent(
  d: Dispatcher,
  fn: (signal: AbortSignal | undefined, task: string, extraCtx: string, role: string, wait: boolean) => Promise<string> | string,
): void {
  d.handlers["run_agent"] = async (signal, args) => {
    const req = decodeArgs<{ task: string; context?: string; role?: string; wait?: boolean }>(args);
    if (req === null) {
      throw new Error("run_agent: json: cannot unmarshal value into Go value of type struct");
    }
    // wait defaults to true when the field is absent.
    const wait = req.wait === undefined || req.wait;
    return await fn(signal, req.task ?? "", req.context ?? "", req.role ?? "", wait);
  };
}

/**
 * RegisterRunAgents registers the run_agents handler into d. fn receives the
 * request context, task list, and timeout in seconds and returns one result
 * per task.
 */
export function registerRunAgents(
  d: Dispatcher,
  fn: (signal: AbortSignal | undefined, tasks: SubAgentTask[], timeoutSecs: number) => SubAgentResult[] | Promise<SubAgentResult[]>,
): void {
  d.handlers["run_agents"] = async (signal, args) => {
    const req = decodeArgs<{
      tasks?: { task: string; context?: string; role?: string }[];
      timeout_seconds?: number;
    }>(args);
    if (req === null) {
      throw new Error("run_agents: json: cannot unmarshal value into Go value of type struct");
    }
    const tasks: SubAgentTask[] = (req.tasks ?? []).map((t) => ({
      task: t.task ?? "",
      context: t.context ?? "",
      role: t.role ?? "",
    }));
    const results = await fn(signal, tasks, req.timeout_seconds ?? 0);

    interface resultJSON {
      task: string;
      status: string;
      result?: string;
      error?: string;
    }
    const out: resultJSON[] = results.map((r) => {
      const rj: resultJSON = { task: r.task, status: "" };
      if (r.err !== null && isDeadlineExceeded(r.err)) {
        rj.status = "timed_out";
      } else if (r.err !== null) {
        rj.status = "failed";
        rj.error = r.err.message;
      } else {
        rj.status = "done";
        rj.result = r.result;
      }
      return rj;
    });
    return JSON.stringify({ results: out });
  };
}

/** isDeadlineExceeded is errors.Is(err, context.DeadlineExceeded): the abort reason was a timeout. */
function isDeadlineExceeded(err: Error): boolean {
  let e: unknown = err;
  while (e instanceof Error) {
    if (e.message === "context deadline exceeded") {
      return true;
    }
    e = e.cause;
  }
  return false;
}

