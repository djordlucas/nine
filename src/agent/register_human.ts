// Port of internal/agent/register_human.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs } from "./workspace.js";

/**
 * AskHumanDef is the ask_human tool definition. It is registered only for
 * interactive sessions (see internal/runtime/builder.go), so it is kept out of
 * InterceptedDefs and appended to the tool list conditionally.
 */
export const AskHumanDef: llm.ToolDef = {
  name: "ask_human",
  displayName: "Ask Human",
  description: "Pause and request input from the human operator before proceeding.",
  input_schema: schema(
    `{"type":"object","required":["question"],"properties":{"question":{"type":"string"},"options":{"type":"array","items":{"type":"string"},"description":"Optional multiple-choice options to present"}}}`,
  ),
};

/**
 * AskHumanFn blocks until the human answers, the turn is cancelled, or the
 * request times out. It returns the answer text, or an error the model can
 * reason about (e.g. a timeout).
 */
export type AskHumanFn = (
  signal: AbortSignal | undefined,
  agentID: string,
  question: string,
  options: string[],
) => Promise<string> | string;

/** RegisterAskHuman registers the ask_human tool for agentID, delegating the blocking wait to fn. */
export function registerAskHuman(d: Dispatcher, agentID: string, fn: AskHumanFn): void {
  d.handlers["ask_human"] = async (signal, args) => {
    const req = decodeArgs<{ question: string; options?: string[] }>(args);
    if (req === null) {
      throw new Error("ask_human: json: cannot unmarshal value into Go value of type struct");
    }
    if ((req.question ?? "").trim() === "") {
      throw new Error("ask_human: question is required");
    }
    return await fn(signal, agentID, req.question!, req.options ?? []);
  };
}
