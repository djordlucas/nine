// Ported from internal/memory/conversations.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern).
import { ErrNoRows, Store, errorMessage } from "./db.js";
import { nowText } from "./time.js";
import "./kv.js"; // installs get/set, called by conversationNameSave/Load
import { patchClass } from "../util/patch.js";

// Conversation is one row from the conversations table.
//
// Wire type: property names are the json tag names. The Go json.RawMessage
// fields (history, scratchpad, queued_messages) are unknown here, holding the
// parsed JSON value, which JSON.stringify re-embeds raw, same as Go; an empty
// raw value is undefined (Go's omitempty drops a zero-length RawMessage).
export interface Conversation {
  id: string;
  history?: unknown;
  scratchpad?: unknown;
  status: string;
  // AgentID names the stored agent this conversation was run from, '' for a
  // directly created conversation (adr/agents-concept.md A5).
  agent_id?: string;
  created_at: string;
  updated_at: string;
  queued_messages?: unknown;
}

// QueuedMessage represents a single queued user message with its consumption status.
//
// Wire type: property names are the json tag names.
export interface QueuedMessage {
  text: string;
  consumed: boolean;
}

// goMarshal renders v the way encoding/json.Marshal does: JSON.stringify plus
// Go's default HTML escaping of <, > and & inside strings.
function goMarshal(v: unknown): string {
  return JSON.stringify(v)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
}

// rawText renders an unknown (a Go json.RawMessage) for storage: a string is
// raw JSON text already and is stored as-is; anything else is stringified; a
// nil RawMessage stores as "" (Go: string(nil) == "").
function rawText(v: unknown): string {
  if (v === undefined || v === null) return "";
  return typeof v === "string" ? v : goMarshal(v);
}

// rawField models json.RawMessage(s) read back from a TEXT column: the parsed
// JSON value, the raw text when it does not parse, undefined when empty.
function rawField(s: string): unknown {
  if (s === "") return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

declare module "./db.js" {
  interface Store {
    // GetQueuedMessages returns all queued messages for a conversation.
    getQueuedMessages(agentID: string): QueuedMessage[] | null;
    // QueueMessage adds a message to the queue for the given agent ID.
    queueMessage(agentID: string, message: string): Promise<void>;
    // MarkConsumed marks the message at the given index as consumed and returns
    // its text. (The Go ctx is unused; it ports to an optional AbortSignal.)
    markConsumed(signal: AbortSignal | undefined, agentID: string, index: number): Promise<string>;
    // MarkAllConsumed marks all unconsumed messages as consumed and returns their texts.
    markAllConsumed(signal: AbortSignal | undefined, agentID: string): Promise<string[] | null>;
    // QueuedMessagesCount returns the total number of queued messages.
    queuedMessagesCount(agentID: string): number;
    // UnconsumedMessagesCount returns the number of unconsumed queued messages.
    unconsumedMessagesCount(agentID: string): number;
    // DrainQueuedMessage atomically marks the oldest unconsumed message as
    // consumed and returns its text.
    drainQueuedMessage(agentID: string): Promise<string>;
    // ConversationCreate creates the conversation row if it doesn't already exist.
    conversationCreate(id: string): void;
    // ConversationSetAgent records which stored agent a conversation was run from.
    conversationSetAgent(id: string, agentID: string): void;
    // ConversationGet returns the conversation by id, or null if not found.
    conversationGet(id: string): Conversation | null;
    conversationUpdateHistory(id: string, history: unknown): void;
    conversationUpdateScratchpad(id: string, scratchpad: unknown): void;
    conversationUpdateQueuedMsgs(id: string, queuedMsgs: unknown): void;
    conversationSetStatus(id: string, status: string): void;
    // ConversationLoad returns the JSON-encoded {history, scratchpad, queued_messages}
    // blob used by the checkpoint store.
    conversationLoad(id: string): [Uint8Array | null, boolean];
    conversationSave(id: string, data: Uint8Array): void;
    conversationDelete(id: string): void;
    conversationNameSave(id: string, name: string): void;
    conversationNameLoad(id: string): string;
  }
}

// GetQueuedMessages returns all queued messages for a conversation.
patchClass(() => Store, "getQueuedMessages", function (this: Store, agentID: string): QueuedMessage[] | null {
  const c = this.conversationGet(agentID);
  if (c === null) {
    return null;
  }
  const q = c.queued_messages;
  if (q === undefined || q === "") {
    // Go: len(c.QueuedMsgs) == 0 || string(c.QueuedMsgs) == ""
    return null;
  }
  if (typeof q === "string") {
    // raw text that did not parse when read: Go's json.Unmarshal error path
    try {
      return JSON.parse(q) as QueuedMessage[];
    } catch (e) {
      throw new Error(`unmarshal queued messages: ${errorMessage(e)}`);
    }
  }
  return q as QueuedMessage[];
});

// QueueMessage adds a message to the queue for the given agent ID.
patchClass(() => Store, "queueMessage", async function (this: Store, agentID: string, message: string): Promise<void> {
  await this.queueMu.withLock(() => {
    this.conversationCreate(agentID);
    const msgs = this.getQueuedMessages(agentID) ?? [];
    msgs.push({ text: message, consumed: false });
    this.conversationUpdateQueuedMsgs(agentID, goMarshal(msgs));
  });
});

// MarkConsumed marks the message at the given index as consumed and returns
// its text. The caller is responsible for appending the text to conversation
// history — the store no longer writes to history directly, because the
// end-of-turn checkpoint would clobber it.
patchClass(() => Store, "markConsumed", async function (this: Store,
  _signal: AbortSignal | undefined,
  agentID: string,
  index: number,
): Promise<string> {
  return this.queueMu.withLock(() => {
    const msgs = this.getQueuedMessages(agentID) ?? [];
    if (index < 0 || index >= msgs.length) {
      throw new Error(`index ${index} out of range (have ${msgs.length} messages)`);
    }
    msgs[index]!.consumed = true;
    this.conversationUpdateQueuedMsgs(agentID, goMarshal(msgs));
    return msgs[index]!.text;
  });
});

// MarkAllConsumed marks all unconsumed messages as consumed and returns their
// texts. The caller is responsible for appending them to conversation history.
patchClass(() => Store, "markAllConsumed", async function (this: Store,
  _signal: AbortSignal | undefined,
  agentID: string,
): Promise<string[] | null> {
  return this.queueMu.withLock(() => {
    const msgs = this.getQueuedMessages(agentID) ?? [];
    let consumed: string[] | null = null;
    for (const m of msgs) {
      if (!m.consumed) {
        m.consumed = true;
        (consumed ??= []).push(m.text);
      }
    }
    if (consumed === null) {
      return null;
    }
    this.conversationUpdateQueuedMsgs(agentID, goMarshal(msgs));
    return consumed;
  });
});

// QueuedMessagesCount returns the total number of queued messages.
patchClass(() => Store, "queuedMessagesCount", function (this: Store, agentID: string): number {
  return (this.getQueuedMessages(agentID) ?? []).length;
});

// UnconsumedMessagesCount returns the number of unconsumed queued messages.
patchClass(() => Store, "unconsumedMessagesCount", function (this: Store, agentID: string): number {
  const msgs = this.getQueuedMessages(agentID) ?? [];
  let count = 0;
  for (const m of msgs) {
    if (!m.consumed) {
      count++;
    }
  }
  return count;
});

// DrainQueuedMessage atomically marks the oldest unconsumed message as
// consumed and returns its text. Returns "" when no unconsumed messages
// remain. The lock ensures the read-mark-write cycle is atomic.
patchClass(() => Store, "drainQueuedMessage", async function (this: Store, agentID: string): Promise<string> {
  return this.queueMu.withLock(() => {
    const msgs = this.getQueuedMessages(agentID) ?? [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i]!;
      if (!m.consumed) {
        msgs[i]!.consumed = true;
        this.conversationUpdateQueuedMsgs(agentID, goMarshal(msgs));
        return msgs[i]!.text;
      }
    }
    return "";
  });
});

// ConversationCreate creates the conversation row if it doesn't already exist.
patchClass(() => Store, "conversationCreate", function (this: Store, id: string): void {
  this.db.exec(`INSERT INTO conversations(id) VALUES(?) ON CONFLICT (id) DO NOTHING`, id);
});

// ConversationSetAgent records which stored agent a conversation was run from
// (adr/agents-concept.md A5) — '' clears it.
patchClass(() => Store, "conversationSetAgent", function (this: Store, id: string, agentID: string): void {
  this.db.exec(
    `UPDATE conversations SET agent_id = ?, updated_at = ? WHERE id = ?`,
    agentID,
    nowText(),
    id,
  );
});

// ConversationGet returns the conversation by id. Returns null if not found.
patchClass(() => Store, "conversationGet", function (this: Store, id: string): Conversation | null {
  let row: unknown[];
  try {
    row = this.db
      .queryRow(
        `SELECT id, history, scratchpad, status, agent_id, created_at, updated_at, queued_messages
		 FROM conversations WHERE id = ?`,
        id,
      )
      .scan();
  } catch (e) {
    if (e === ErrNoRows) return null;
    throw e;
  }
  const [cid, historyStr, scratchpadStr, status, agentID, createdAt, updatedAt, queuedMsgsStr] = row as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  return {
    id: cid,
    history: rawField(historyStr),
    scratchpad: rawField(scratchpadStr),
    status,
    agent_id: agentID === "" ? undefined : agentID, // omitempty
    created_at: createdAt,
    updated_at: updatedAt,
    queued_messages: rawField(queuedMsgsStr),
  };
});

// ConversationUpdateHistory updates the history blob for a conversation.
patchClass(() => Store, "conversationUpdateHistory", function (this: Store, id: string, history: unknown): void {
  this.db.exec(`UPDATE conversations SET history=?, updated_at=? WHERE id=?`, rawText(history), nowText(), id);
});

// ConversationUpdateScratchpad updates the scratchpad blob for a conversation.
patchClass(() => Store, "conversationUpdateScratchpad", function (this: Store, id: string, scratchpad: unknown): void {
  this.db.exec(
    `UPDATE conversations SET scratchpad=?, updated_at=? WHERE id=?`,
    rawText(scratchpad),
    nowText(),
    id,
  );
});

patchClass(() => Store, "conversationUpdateQueuedMsgs", function (this: Store, id: string, queuedMsgs: unknown): void {
  this.db.exec(
    `UPDATE conversations SET queued_messages=?, updated_at=? WHERE id=?`,
    rawText(queuedMsgs),
    nowText(),
    id,
  );
});

// ConversationSetStatus updates the status field for a conversation.
patchClass(() => Store, "conversationSetStatus", function (this: Store, id: string, status: string): void {
  this.db.exec(`UPDATE conversations SET status=?, updated_at=? WHERE id=?`, status, nowText(), id);
});

// ConversationLoad returns (data, true) where data is the JSON-encoded
// {history, scratchpad, queued_messages} blob used by the checkpoint store. Returns (null, false)
// if not found.
patchClass(() => Store, "conversationLoad", function (this: Store, id: string): [Uint8Array | null, boolean] {
  const c = this.conversationGet(id);
  if (c === null) {
    return [null, false];
  }
  // Go marshals the anonymous struct with omitempty; JSON.stringify drops the
  // undefined fields the same way.
  const data = new TextEncoder().encode(
    goMarshal({ history: c.history, scratchpad: c.scratchpad, queued_messages: c.queued_messages }),
  );
  return [data, true];
});

// ConversationSave upserts a conversation's history, scratchpad, and queued messages from a
// JSON blob of the form {history: [...], scratchpad: [...], queued_messages: [...]}.
// Queued messages are only overwritten if the blob includes the field — the
// checkpoint (loop.SaveState) does not, so preserving the queue avoids clobbering
// messages added while a turn was in flight.
patchClass(() => Store, "conversationSave", function (this: Store, id: string, data: Uint8Array): void {
  const text = new TextDecoder().decode(data);
  // Check if the queued_messages field is explicitly present in the blob.
  // A checkpoint from loop.SaveState omits it entirely; we must not clobber
  // the queue in that case. Use a raw decode to detect field presence.
  const raw = JSON.parse(text) as Record<string, unknown>;
  const hasQueued = "queued_messages" in raw;
  const cp = raw as { history?: unknown; scratchpad?: unknown; queued_messages?: unknown };
  this.conversationCreate(id);
  this.conversationUpdateHistory(id, cp.history);
  this.conversationUpdateScratchpad(id, cp.scratchpad);
  // Only overwrite queued messages if the blob explicitly includes the field.
  // A checkpoint from loop.SaveState omits it, and overwriting with empty
  // would erase messages queued by the daemon while a turn was in flight.
  if (hasQueued) {
    this.conversationUpdateQueuedMsgs(id, cp.queued_messages);
  }
});

// ConversationDelete removes a conversation row (its checkpointed history and
// scratchpad). It is a no-op if no such row exists, so terminating an
// already-gone session is not an error.
patchClass(() => Store, "conversationDelete", function (this: Store, id: string): void {
  this.db.exec(`DELETE FROM conversations WHERE id = ?`, id);
});

// ConversationNameSave stores the display name for a conversation in kv.
patchClass(() => Store, "conversationNameSave", function (this: Store, id: string, name: string): void {
  this.set("name:" + id, name);
});

// ConversationNameLoad returns the display name for a conversation, or "".
patchClass(() => Store, "conversationNameLoad", function (this: Store, id: string): string {
  const [v] = this.get("name:" + id);
  if (v.startsWith("")) {
    // always true, just for clarity
    return v;
  }
  return v;
});
