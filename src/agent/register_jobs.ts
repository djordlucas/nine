// Port of internal/agent/register_jobs.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs } from "./workspace.js";

/**
 * JobToolNames are the model-facing background-job tools
 * (docs/plugin-capabilities.md §5). Granted whenever the job registry is wired,
 * regardless of the role allowlist — like tool_list — so an agent that started a
 * job can always follow up on it.
 */
export const JobToolNames = ["job_wait", "job_check", "job_list", "job_cancel"];

/**
 * defaultJobWaitSeconds is job_wait's timeout when the model names none, and the
 * clamp bounds keep a model from blocking a turn open indefinitely or asking for
 * a nonsensical wait. The turn's own budget (signal) caps it further.
 */
const defaultJobWaitSeconds = 60;
const maxJobWaitSeconds = 600;

export const jobToolDefs: llm.ToolDef[] = [
  {
    name: "job_wait",
    displayName: "Wait for Job",
    description:
      "Wait for a background job (one a long-running tool started) to finish, then return its result. If it has not finished in time, this returns its current progress instead — that is NOT an error: you can simply move on and check again later. Use the handle from when the job started, or from job_list.",
    input_schema: schema(
      `{"type":"object","required":["handle"],"properties":{"handle":{"type":"string","description":"The job handle, e.g. job_7f3a."},"timeout_seconds":{"type":"integer","description":"How long to wait before returning. Default 60."}}}`,
    ),
  },
  {
    name: "job_check",
    displayName: "Check Job",
    description:
      "Return a background job's current state and progress — and its result if it has finished — without waiting. Use it to poll a job you are not blocking on.",
    input_schema: schema(
      `{"type":"object","required":["handle"],"properties":{"handle":{"type":"string","description":"The job handle, e.g. job_7f3a."}}}`,
    ),
  },
  {
    name: "job_list",
    displayName: "List Jobs",
    description: "List your outstanding background jobs — handle, tool, age, and progress. Use it to see what is still running.",
    input_schema: schema(`{"type":"object","properties":{}}`),
  },
  {
    name: "job_cancel",
    displayName: "Cancel Job",
    description: "Request cancellation of a background job. Best-effort; the job stops as soon as the plugin notices.",
    input_schema: schema(
      `{"type":"object","required":["handle"],"properties":{"handle":{"type":"string","description":"The job handle, e.g. job_7f3a."}}}`,
    ),
  },
];

/**
 * JobTools backs the model-facing job tools. It is implemented in the runtime,
 * which owns the registry store and the plugin manager; every method returns the
 * exact string the model sees. Wait never returns an error for a timeout — a
 * still-running job is a normal answer, not a failure.
 */
export interface JobTools {
  wait(signal: AbortSignal | undefined, handle: string, timeoutMs: number): Promise<string> | string;
  check(signal: AbortSignal | undefined, handle: string): Promise<string> | string;
  list(signal: AbortSignal | undefined): Promise<string> | string;
  cancel(signal: AbortSignal | undefined, handle: string): Promise<string> | string;
}

/** RegisterJobTools registers the four job tools into d, dispatching to ops. */
export function registerJobTools(d: Dispatcher, ops: JobTools): void {
  d.handlers["job_wait"] = async (signal, args) => {
    const req = decodeArgs<{ handle: string; timeout_seconds?: number }>(args);
    if (req === null) {
      throw new Error("job_wait: json: cannot unmarshal value into Go value of type struct");
    }
    if ((req.handle ?? "") === "") {
      throw new Error("job_wait: handle is required");
    }
    let secs = req.timeout_seconds ?? 0;
    if (secs <= 0) {
      secs = defaultJobWaitSeconds;
    }
    secs = Math.min(secs, maxJobWaitSeconds);
    // Go: time.Duration(secs) * time.Second — durations are milliseconds here.
    return await ops.wait(signal, req.handle!, secs * 1000);
  };

  d.handlers["job_check"] = async (signal, args) => {
    const handle = jobHandleArg(args, "job_check");
    return await ops.check(signal, handle);
  };

  d.handlers["job_list"] = async (signal) => {
    return await ops.list(signal);
  };

  d.handlers["job_cancel"] = async (signal, args) => {
    const handle = jobHandleArg(args, "job_cancel");
    return await ops.cancel(signal, handle);
  };
}

function jobHandleArg(args: unknown, tool: string): string {
  const req = decodeArgs<{ handle: string }>(args);
  if (req === null) {
    throw new Error(`${tool}: json: cannot unmarshal value into Go value of type struct`);
  }
  if ((req.handle ?? "") === "") {
    throw new Error(`${tool}: handle is required`);
  }
  return req.handle!;
}

