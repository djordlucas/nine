import { describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";

// restrictTo prunes handlers outside the allowlist so a disallowed tool
// dispatches as unknown (spec/contracts/roles.md R-ROLE.4, boundary 2).
describe("restrictTo", () => {
  it("prunes handlers outside the allowlist", async () => {
    const d = new Dispatcher();
    const ok = () => "ok";
    d.injectHandler("keep_me", ok);
    d.injectHandler("drop_me", ok);
    d.injectHandler("gap_report", ok);

    d.restrictTo(["gap_report", "keep_me", "not_registered"]);

    expect(() => d.dispatch(undefined, "keep_me", {})).not.toThrow();
    // gap_report must survive every allowlist (R-ROLE.5).
    expect(() => d.dispatch(undefined, "gap_report", {})).not.toThrow();

    const err = (await d.dispatch(undefined, "drop_me", {}).then(
      () => null,
      (e: unknown) => e,
    )) as Error | null;
    expect(err).not.toBeNull();
    expect(err!.message).toContain("unknown tool");
    // Allowlisted-but-unregistered names are ignored, not created (R-ROLE.5).
    expect(d.has("not_registered")).toBe(false);
  });
});
