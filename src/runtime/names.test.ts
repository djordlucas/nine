import { describe, expect, it } from "vitest";

import { MaxConversationName, TypeSetName, type ProgressEvent } from "../protocol/types.js";
import { openTestStore } from "../memory/helpers.test.js";
import "../memory/index.js";
import { newInMemoryCheckpointStore } from "./store.js";
import { newStores } from "./store.js";
import { nameFromPrompt } from "./names.js";
import { dial, finalResp, makeFactory, seqProvider, startDaemon } from "./harness.test.js";
import "./index.js";

// Port of internal/runtime/names_test.go.

describe("nameFromPrompt", () => {
  it("slugs the first few words", () => {
    const cases: Array<[string, string]> = [
      ["help me refactor the auth module", "help-me-refactor-the-auth"],
      ["what is 2+2", "what-is-22"],
      ["Fix the bug", "fix-the-bug"],
      ["   ", ""],
      ["", ""],
      ["one two three four five six seven", "one-two-three-four-five"],
      ["Hello, World! How are you doing today?", "hello-world-how-are-you"],
      // single long word is truncated at 32 chars
      ["abcdefghijklmnopqrstuvwxyzabcdefghijklm", "abcdefghijklmnopqrstuvwxyzabcdef"],
    ];
    for (const [input, want] of cases) {
      expect(nameFromPrompt(input), JSON.stringify(input)).toBe(want);
    }
  });
});

describe("session names", () => {
  it("is set on the first turn", async () => {
    const [, sock] = await startDaemon(makeFactory(seqProvider([finalResp("ok")])), null, null);
    const c = await dial(sock);

    const id = await c.newConversation();

    let gotName = "";
    await c.turnWithProgress(id, "help me write a test", (evt: ProgressEvent) => {
      if (evt.type === TypeSetName) {
        gotName = evt.text ?? "";
      }
    });
    expect(gotName).toBe("help-me-write-a-test");
  });

  it("appears in status", async () => {
    const [, sock] = await startDaemon(makeFactory(seqProvider([finalResp("ok")])), null, null);
    const c = await dial(sock);

    const id = await c.newConversation();
    await c.turn(id, "fix the login bug");

    const info = await c.status();
    const found = info.agents.find((a) => a.id === id);
    expect(found, "agent not found in status").toBeDefined();
    expect(found!.name ?? "").toBe("fix-the-login-bug");
  });

  it("is not set before the first turn", async () => {
    const [, sock] = await startDaemon(makeFactory(seqProvider([finalResp("ok")])), null, null);
    const c = await dial(sock);

    const id = await c.newConversation();

    const info = await c.status();
    for (const a of info.agents) {
      if (a.id === id) {
        expect(a.name ?? "").toBe("");
      }
    }
  });

  it("is not overwritten on subsequent turns", async () => {
    const [, sock] = await startDaemon(makeFactory(seqProvider([finalResp("r1"), finalResp("r2")])), null, null);
    const c = await dial(sock);

    const id = await c.newConversation();
    await c.turn(id, "first prompt sets name");
    await c.turn(id, "second prompt should not change name");

    const info = await c.status();
    for (const a of info.agents) {
      if (a.id === id) {
        expect(a.name ?? "").toBe("first-prompt-sets-name");
      }
    }
  });

  it("attach resolves by name", async () => {
    const [, sock] = await startDaemon(makeFactory(seqProvider([finalResp("ok"), finalResp("ok2")])), null, null);
    const c = await dial(sock);

    const id = await c.newConversation();
    await c.turn(id, "debug the cache layer");

    const c2 = await dial(sock);
    const res = await c2.attach("debug-the-cache-layer");
    expect(res.agentId).toBe(id);
  });

  it("attach resolves by prefix", async () => {
    const [, sock] = await startDaemon(makeFactory(seqProvider([finalResp("ok"), finalResp("ok2")])), null, null);
    const c = await dial(sock);

    const id = await c.newConversation();
    await c.turn(id, "some task");

    const prefix = id.slice(0, 8);
    const c2 = await dial(sock);
    const res2 = await c2.attach(prefix);
    expect(res2.agentId).toBe(id);
  });

  it("is persisted and restored on attach", async () => {
    const ckpt = newInMemoryCheckpointStore();
    const provider = seqProvider([finalResp("ok")]);
    const [, sock] = await startDaemon(makeFactory(provider), ckpt, null);
    const c = await dial(sock);

    const id = await c.newConversation();
    await c.turn(id, "refactor the payment service");
    c.close();

    // New daemon backed by the same checkpoint store.
    const [, sock2] = await startDaemon(makeFactory(provider), ckpt, null);
    const c2 = await dial(sock2);

    const ar = await c2.attach(id);
    expect(ar.name).toBe("refactor-the-payment-service");
  });

  // The operator's name replaces the inferred one, and a later turn does not
  // rename the conversation back; a name that is empty, too long or more than
  // one line is refused, and so is a conversation that does not exist. Both
  // names are kept in the store, where they outlive the daemon.
  it("is renamed by the operator and survives later turns", async () => {
    const store = await openTestStore();
    const [ckpt] = newStores(store);
    const [d, sock] = await startDaemon(makeFactory(seqProvider([finalResp("ok"), finalResp("again")])), ckpt, null);
    d.configureMemory(store);
    const c = await dial(sock);

    const id = await c.newConversation();
    await c.turn(id, "fix the login bug");
    expect(store.conversationNameLoad(id)).toBe("fix-the-login-bug");
    const name = await c.renameSession(id, "  Login bug  ");
    expect(name).toBe("Login bug");
    await c.turn(id, "and the logout one");
    const info = await c.status();
    for (const a of info.agents) {
      if (a.id === id) {
        expect(a.name ?? "").toBe("Login bug");
      }
    }
    expect(store.conversationNameLoad(id)).toBe("Login bug");

    const cases: Array<[string, string, string]> = [
      [id, "   ", "may not be empty"],
      [id, "x".repeat(MaxConversationName + 1), "at most"],
      [id, "two\nlines", "one line"],
      ["nope", "Name", "not found"],
    ];
    for (const [tid, newName, want] of cases) {
      await expect(c.renameSession(tid, newName), `${tid} → ${JSON.stringify(newName)}`).rejects.toThrow(want);
    }
  });
});
