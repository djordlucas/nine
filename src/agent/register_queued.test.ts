import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerQueuedTools, type QueuedMessage } from "./register_queued.js";
import { open as openStore, type Store } from "../memory/db.js";
import "../memory/conversations.js"; // installs the queued-message methods on Store

const stores: Store[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function newTestStore(): Promise<Store> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-queued-"));
  dirs.push(dir);
  const store = await openStore(path.join(dir, "test.db"));
  stores.push(store);
  return store;
}

function newDispatcher(store: Store, agentID: string, consumed: string[]): Dispatcher {
  const d = new Dispatcher();
  registerQueuedTools(
    d,
    store,
    () => agentID,
    (text: string) => consumed.push(text),
  );
  return d;
}

describe("queued messages tools", () => {
  it("get returns the queue", async () => {
    const store = await newTestStore();
    await store.queueMessage("q-agent-1", "hello");
    await store.queueMessage("q-agent-1", "world");

    const consumed: string[] = [];
    const d = newDispatcher(store, "q-agent-1", consumed);

    const res = await d.dispatch(undefined, "queued_messages_get", {});
    const out = JSON.parse(res.output) as { messages: QueuedMessage[] };
    expect(out.messages).toHaveLength(2);
    expect(out.messages[0]!.text).toBe("hello");
    expect(out.messages[1]!.text).toBe("world");
  });

  it("mark_consumed consumes one and fires the callback", async () => {
    const store = await newTestStore();
    await store.queueMessage("q-agent-2", "first");
    await store.queueMessage("q-agent-2", "second");

    const consumed: string[] = [];
    const d = newDispatcher(store, "q-agent-2", consumed);

    const res = await d.dispatch(undefined, "queued_message_mark_consumed", { index: 0 });
    expect(res.output).toBe("first");
    expect(consumed).toEqual(["first"]);

    // The message is marked consumed in the store.
    const msgs = (await store.getQueuedMessages("q-agent-2"))!;
    expect(msgs[0]!.consumed).toBe(true);
    expect(msgs[1]!.consumed).toBe(false);
  });

  it("mark_all_consumed drains the queue", async () => {
    const store = await newTestStore();
    await store.queueMessage("q-agent-3", "a");
    await store.queueMessage("q-agent-3", "b");

    const consumed: string[] = [];
    const d = newDispatcher(store, "q-agent-3", consumed);

    const res = await d.dispatch(undefined, "queued_messages_mark_all_consumed", {});
    expect(consumed).toEqual(["a", "b"]);
    expect(res.output).toBe("marked 2 messages as consumed");
    expect(store.unconsumedMessagesCount("q-agent-3")).toBe(0);
  });

  it("count reports the total", async () => {
    const store = await newTestStore();
    await store.queueMessage("q-agent-4", "one");
    await store.queueMessage("q-agent-4", "two");

    const d = newDispatcher(store, "q-agent-4", []);
    const res = await d.dispatch(undefined, "queued_messages_count", {});
    expect(res.output).toBe("2");
  });

  it("unconsumed_count excludes consumed", async () => {
    const store = await newTestStore();
    await store.queueMessage("q-agent-5", "one");
    await store.queueMessage("q-agent-5", "two");
    await store.markConsumed(undefined, "q-agent-5", 0);

    const d = newDispatcher(store, "q-agent-5", []);
    const res = await d.dispatch(undefined, "queued_messages_unconsumed_count", {});
    expect(res.output).toBe("1");
  });

  it("refuses an out-of-range index", async () => {
    const store = await newTestStore();
    await store.queueMessage("q-agent-6", "only");

    const d = newDispatcher(store, "q-agent-6", []);
    await expect(d.dispatch(undefined, "queued_message_mark_consumed", { index: 5 })).rejects.toThrow();
  });

  it("registers nothing with a null store", async () => {
    // RegisterQueuedTools with a nil store is a no-op — no panic.
    const d = new Dispatcher();
    registerQueuedTools(d, null, () => "x", null);
    await expect(d.dispatch(undefined, "queued_messages_count", {})).rejects.toThrow();
  });
});
