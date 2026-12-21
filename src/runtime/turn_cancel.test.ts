import { describe, expect, it } from "vitest";

import { providerFunc, type Request, type Response } from "../llm/provider.js";
import { TurnOutcome } from "../protocol/types.js";
import { dial, finalResp, operatorHarness } from "./harness.test.js";

// Port of internal/runtime/turn_cancel_test.go.

// A cancelled turn ends as "turn cancelled"; the session stays, and its next
// turn runs.
describe("turn cancel", () => {
  it("ends the running turn and keeps the session", async () => {
    let calls = 0;
    const provider = providerFunc((signal: AbortSignal | undefined, _req: Request): Promise<Response> => {
      calls++;
      if (calls === 1) {
        // the first turn's model call never answers until cancelled
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("context canceled")), { once: true });
        });
      }
      return Promise.resolve(finalResp("second answer"));
    });
    const [, sock] = await operatorHarness(provider);
    const c = await dial(sock);
    const c2 = await dial(sock);
    const id = await c.newConversation();

    const ranIdle = await c2.cancelTurn(id);
    expect(ranIdle).toBe(false);
    await expect(c2.cancelTurn("no-such-session")).rejects.toThrow(/not found/);

    const first = c.submitTurn(id, "first", false);

    const deadline = Date.now() + 5000;
    while (calls === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const ran = await c2.cancelTurn(id);
    expect(ran).toBe(true);
    const [outcome, detail, err] = await Promise.race([
      first,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the cancelled turn never ended")), 10_000)),
    ]);
    expect(outcome).toBe(TurnOutcome.Failed);
    expect(detail).toBe("turn cancelled");
    expect(err).toBeNull();

    const reply = await c.turn(id, "second");
    expect(reply).toBe("second answer");
  }, 20_000);
});
