// Port of internal/agent/register_notify.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs } from "./workspace.js";

/**
 * notifyToolDefs is the notify_user tool: the human-output surface for a
 * background agent that has no interactive conversation to speak into
 * (adr/predefined-agents-design.md §5 piece 2).
 */
export const notifyToolDefs: llm.ToolDef[] = [
  {
    name: "notify_user",
    displayName: "Notify User",
    description:
      "Post a concise finding or alert to the human's notification feed. You are a background agent with no live conversation, so this is how a human learns what you found. Use it only when something genuinely warrants human attention; keep it short and specific. Readable with `nine notifications`.",
    input_schema: schema(
      `{"type":"object","required":["text"],"properties":{"text":{"type":"string","description":"The message to show the human. One or two sentences."}}}`,
    ),
  },
];

/**
 * RegisterNotifyUser registers the notify_user handler into d. agentID
 * attributes the notification to its posting agent; add appends it to the
 * human-facing feed.
 */
export function registerNotifyUser(d: Dispatcher, agentID: string, add: (agentID: string, text: string) => void): void {
  d.handlers["notify_user"] = (_signal, args) => {
    const req = decodeArgs<{ text: string }>(args);
    if (req === null) {
      throw new Error("notify_user: json: cannot unmarshal value into Go value of type struct");
    }
    if ((req.text ?? "").trim() === "") {
      throw new Error("notify_user: text is required");
    }
    add(agentID, req.text!);
    return "notification posted to the user's feed";
  };
}
