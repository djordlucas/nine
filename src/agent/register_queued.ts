// Port of internal/agent/register_queued.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { QueuedMessage as MemoryQueuedMessage } from "../memory/conversations.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs, errMsg } from "./workspace.js";

/** QueuedMessage represents a single queued message with its consumption status. */
export type QueuedMessage = MemoryQueuedMessage;

export const queuedToolDefs: llm.ToolDef[] = [
  {
    name: "queued_messages_get",
    displayName: "Get Queued Messages",
    description:
      "Read all messages currently queued for this session. Returns messages with their consumption status. Queued messages are user replies that were added while the session was busy, and are NOT automatically included in the model's context. Each message has a 'consumed' field indicating whether it has been processed. Use queued_message_mark_consumed to mark individual messages as consumed after processing them.",
    input_schema: schema(`{"type":"object"}`),
  },
  {
    name: "queued_message_mark_consumed",
    displayName: "Mark Message Consumed",
    description:
      "Mark a specific queued message as consumed by its index. Once marked as consumed, the message will be moved to conversation history and appear in future context. This allows fine-grained control: you can process some messages and leave others in the queue.",
    input_schema: schema(
      `{"type":"object","required":["index"],"properties":{"index":{"type":"integer","description":"0-based index of the message to mark as consumed"}}}`,
    ),
  },
  {
    name: "queued_messages_mark_all_consumed",
    displayName: "Mark All Messages Consumed",
    description:
      "Mark all queued messages as consumed. This moves all messages to conversation history so they will appear in future context as normal user messages.",
    input_schema: schema(`{"type":"object"}`),
  },
  {
    name: "queued_messages_count",
    displayName: "Queued Messages Count",
    description: "Get the number of messages currently queued for this session (including both consumed and unconsumed).",
    input_schema: schema(`{"type":"object"}`),
  },
  {
    name: "queued_messages_unconsumed_count",
    displayName: "Unconsumed Messages Count",
    description: "Get the number of unconsumed messages currently queued for this session.",
    input_schema: schema(`{"type":"object"}`),
  },
];

/** QueuedMessagesStore is the persistence interface for queued messages. */
export interface QueuedMessagesStore {
  /** GetQueuedMessages returns all queued messages with their consumption status. */
  getQueuedMessages(agentID: string): (QueuedMessage[] | null) | Promise<QueuedMessage[] | null>;
  /**
   * MarkConsumed marks a specific message as consumed and returns its text.
   * The caller is responsible for appending it to the conversation history.
   */
  markConsumed(signal: AbortSignal | undefined, agentID: string, index: number): string | Promise<string>;
  /**
   * MarkAllConsumed marks all unconsumed messages as consumed and returns
   * their texts. The caller is responsible for appending them to history.
   */
  markAllConsumed(signal: AbortSignal | undefined, agentID: string): (string[] | null) | Promise<string[] | null>;
  /** QueueMessage adds a message to the queue for the given agent ID. */
  queueMessage(agentID: string, message: string): void | Promise<void>;
  /** QueuedMessagesCount returns the total number of queued messages. */
  queuedMessagesCount(agentID: string): number | Promise<number>;
  /** UnconsumedMessagesCount returns the number of unconsumed queued messages. */
  unconsumedMessagesCount(agentID: string): number | Promise<number>;
}

/**
 * RegisterQueuedTools registers the queued messages tools into d.
 * onConsumed, when non-null, is called for each consumed message so the loop
 * can append it to in-memory history — avoiding a clobber by the end-of-turn
 * checkpoint.
 */
export function registerQueuedTools(
  d: Dispatcher,
  store: QueuedMessagesStore | null,
  getAgentID: () => string,
  onConsumed: ((text: string) => void) | null,
): void {
  if (store === null) {
    return;
  }

  d.handlers["queued_messages_get"] = async () => {
    const agentID = getAgentID();
    if (agentID === "") {
      throw new Error("no agent ID available");
    }
    let msgs;
    try {
      msgs = await store.getQueuedMessages(agentID);
    } catch (err) {
      throw new Error(`get queued messages: ${errMsg(err)}`, { cause: err });
    }
    return JSON.stringify({ messages: msgs });
  };

  d.handlers["queued_message_mark_consumed"] = async (signal, args) => {
    const agentID = getAgentID();
    if (agentID === "") {
      throw new Error("no agent ID available");
    }
    const req = decodeArgs<{ index: number }>(args);
    if (req === null) {
      throw new Error(`invalid arguments: json: cannot unmarshal value into Go value of type struct`);
    }
    if ((req.index ?? 0) < 0) {
      throw new Error("index must be non-negative");
    }
    let msg: string;
    try {
      msg = await store.markConsumed(signal, agentID, req.index ?? 0);
    } catch (err) {
      throw new Error(`mark consumed: ${errMsg(err)}`, { cause: err });
    }
    if (onConsumed !== null) {
      onConsumed(msg);
    }
    return msg;
  };

  d.handlers["queued_messages_mark_all_consumed"] = async (signal) => {
    const agentID = getAgentID();
    if (agentID === "") {
      throw new Error("no agent ID available");
    }
    let texts: string[] | null;
    try {
      texts = await store.markAllConsumed(signal, agentID);
    } catch (err) {
      throw new Error(`mark all consumed: ${errMsg(err)}`, { cause: err });
    }
    if (onConsumed !== null) {
      for (const t of texts ?? []) {
        onConsumed(t);
      }
    }
    return `marked ${(texts ?? []).length} messages as consumed`;
  };

  d.handlers["queued_messages_count"] = async () => {
    const agentID = getAgentID();
    if (agentID === "") {
      throw new Error("no agent ID available");
    }
    let count: number;
    try {
      count = await store.queuedMessagesCount(agentID);
    } catch (err) {
      throw new Error(`get queued messages count: ${errMsg(err)}`, { cause: err });
    }
    return `${count}`;
  };

  d.handlers["queued_messages_unconsumed_count"] = async () => {
    const agentID = getAgentID();
    if (agentID === "") {
      throw new Error("no agent ID available");
    }
    let count: number;
    try {
      count = await store.unconsumedMessagesCount(agentID);
    } catch (err) {
      throw new Error(`get unconsumed messages count: ${errMsg(err)}`, { cause: err });
    }
    return `${count}`;
  };
}
