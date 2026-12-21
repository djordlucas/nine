import { describe, expect, it } from "vitest";

import { DefaultMaxOutputTokens } from "../agent/dispatcher.js";
import { SpillPathPrefix } from "../agent/spill.js";
import { newDispatcher } from "../agent/dispatcher.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import { ToolStateQuota } from "../memory/tool_state.js";
import { registerLargeOutput, sanitizePathSegment, spillPath, sweepSpills, sweepToolState } from "./spill.js";

// Port of internal/runtime/spill_test.go.

describe("spill paths", () => {
  it("has the spill shape and never collides", () => {
    const p = spillPath("agent-42", "http_get");
    expect(p.startsWith(SpillPathPrefix)).toBe(true);
    expect(p.startsWith("spill/agent-42/http_get-")).toBe(true);
    expect(p.endsWith(".txt")).toBe(true);
    // Parallel tool calls in one turn must not collide.
    expect(p).not.toBe(spillPath("agent-42", "http_get"));
  });

  it("sanitizes a path segment", () => {
    const tests: Array<[string, string]> = [
      ["http_get", "http_get"],
      ["a/../../etc", "a-------etc"], // no segment can introduce a directory boundary
      ["weird name!", "weird-name-"],
      ["", "unknown"],
      ["Agent-42_beta", "Agent-42_beta"],
    ];
    for (const [input, want] of tests) {
      expect(sanitizePathSegment(input), JSON.stringify(input)).toBe(want);
    }
    expect(sanitizePathSegment("a/b")).not.toContain("/");
  });
});

// The whole point of the feature, end to end against a real store: a tool
// returns more than the cap, the daemon stores it and hands the model a path,
// and a second tool receives the full payload through that path without the
// bytes ever appearing in an observation.
describe("spill then ref round trip", () => {
  it("spills an over-cap output and resolves the ref", async () => {
    const store = await openTestStore();

    const payload = "PAYLOAD-".repeat(DefaultMaxOutputTokens); // well over the cap
    const d = newDispatcher();
    d.injectHandler("fetch_big", () => payload);
    let consumed = "";
    // `content` is declared as a ref exactly as a plugin would declare it in
    // the input schema it advertises.
    d.injectHandlerWithSchema(
      "consume",
      { type: "object", properties: { content: { type: "string", "x-nine-ref": true } } },
      (_signal, args) => {
        const req = (typeof args === "string" ? JSON.parse(args) : args) as { content?: string };
        consumed = req.content ?? "";
        return "consumed";
      },
    );
    registerLargeOutput(d, store, "agent-42", "");

    // Step 1: the over-cap fetch spills.
    const res = await d.dispatch(undefined, "fetch_big", null);
    expect(res.spillPath).not.toBe("");
    expect(res.output).not.toContain(payload);
    expect(res.output).toContain(res.spillPath);

    // The full output really is in the store, in one piece.
    const [stored, found] = store.fileFetch(res.spillPath);
    expect(found).toBe(true);
    expect(stored).toBe(payload);

    // Step 2: the model passes the path to the tool's declared ref parameter.
    await d.dispatch(undefined, "consume", JSON.stringify({ content: res.spillPath }));
    expect(consumed).toBe(payload);
  });
});

describe("sweepSpills", () => {
  it("removes only spills outside the retention", async () => {
    const store = await openTestStore();
    store.fileStore("spill/agent-1/tool-aa.txt", "debris");
    store.fileStore("runbooks/keep.md", "durable");

    // A fresh spill survives the real retention window.
    sweepSpills(store);
    expect(store.fileFetch("spill/agent-1/tool-aa.txt")[1]).toBe(true);
    expect(store.fileFetch("runbooks/keep.md")[1]).toBe(true);
  });
});

// The sweeper reclaims expired durable state as well as expired spills. Expiry
// is applied on read too, so a ttl is honoured between ticks — but nothing
// else deletes the row, so without this a tool using ttl would grow the
// database forever.
describe("sweepToolState", () => {
  it("reclaims expired tool state rows", async () => {
    const store = await openTestStore();

    store.toolStateSet("watcher", "", "seen", "v", { maxKeys: 0, maxValueKB: 0, maxTotalKB: 0, ttlMs: 1 } as ToolStateQuota);
    store.toolStateSet("watcher", "", "keep", "v", { maxKeys: 0, maxValueKB: 0, maxTotalKB: 0, ttlMs: 0 } as ToolStateQuota);
    await new Promise((r) => setTimeout(r, 20));

    sweepToolState(store);

    // The expired row is gone from the table, not merely filtered on read.
    const [keys] = store.toolStateUsage("watcher", "");
    expect(keys).toBe(1);
    expect(store.toolStateGet("watcher", "", "keep")[1]).toBe(true);
  });
});

describe("registerLargeOutput without a store", () => {
  it("caps without spilling and does not panic", async () => {
    const d = newDispatcher();
    d.injectHandler("big", () => "x".repeat(DefaultMaxOutputTokens * 8));
    registerLargeOutput(d, null, "agent-1", ""); // must not throw or register a sink

    const res = await d.dispatch(undefined, "big", null);
    expect(res.spillPath).toBe("");
    expect(res.truncated).toBe(true);
  });
});
