import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import "./worker_tokens.js";

// Port of internal/memory/worker_tokens_test.go.
describe("worker token lifecycle", () => {
  it("creates, validates, expires and revokes", async () => {
    const store = await openTestStore();

    const raw = store.workerTokenCreate("w1", "executor", 60_000);
    expect(raw).not.toBe("");
    const [info, ok] = store.workerTokenValidate(raw);
    expect(ok).toBe(true);
    expect(info.agentID).toBe("w1");
    expect(info.role).toBe("executor");

    expect(store.workerTokenValidate("garbage")[1]).toBe(false);

    // Expired token: mint with a negative ttl, then validate.
    const old = store.workerTokenCreate("w2", "monitor", -60_000);
    expect(store.workerTokenValidate(old)[1]).toBe(false);

    // Revocation by agent.
    store.workerTokenRevokeAgent("w1");
    expect(store.workerTokenValidate(raw)[1]).toBe(false);
  });
});
