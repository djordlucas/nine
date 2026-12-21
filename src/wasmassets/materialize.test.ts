import { chmodSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkRunnerPerms } from "./materialize.js";

describe("checkRunnerPerms", () => {
  it("warns on a world-writable runner, not on read-only or missing ones", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nine-wasmassets-test-"));
    try {
      const writable = path.join(dir, "runner-writable");
      writeFileSync(writable, "x");
      chmodSync(writable, 0o777);
      expect(await checkRunnerPerms(writable)).not.toBe("");

      const ro = path.join(dir, "runner-ro");
      writeFileSync(ro, "x");
      chmodSync(ro, 0o500);
      expect(await checkRunnerPerms(ro)).toBe("");

      expect(await checkRunnerPerms(path.join(dir, "missing"))).toBe("");
    } finally {
      // Some fixtures are read-only; clear the bit so rm can remove them.
      try {
        chmodSync(path.join(dir, "runner-ro"), 0o700);
      } catch {
        // fixture may not exist
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
