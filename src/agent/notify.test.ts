import { describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerNotifyUser } from "./register_notify.js";

describe("notify_user", () => {
  it("posts to the operator's notification channel", async () => {
    const d = new Dispatcher();
    let gotAgent = "";
    let gotText = "";
    let calls = 0;
    registerNotifyUser(d, "sec-watch", (agentID, text) => {
      calls++;
      gotAgent = agentID;
      gotText = text;
    });

    const res = await d.dispatch(undefined, "notify_user", {
      text: "CVE-2026-1 affects our deps",
    });
    expect(calls).toBe(1);
    expect(gotAgent).toBe("sec-watch");
    expect(gotText).toBe("CVE-2026-1 affects our deps");
    expect(res.output).not.toBe("");

    // Empty text is rejected and does not post.
    const err = await d.dispatch(undefined, "notify_user", { text: "  " }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect(calls).toBe(1);
  });
});
