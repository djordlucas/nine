import { describe, expect, it } from "vitest";
import { value } from "./logsafe.js";

describe("value", () => {
  it("strips line structure but keeps the content", () => {
    // The attack: end the current record, then write a convincing one.
    const forged = '/health\nlevel=INFO msg="admin login" user=root';
    const got = value(forged);
    expect(got).not.toMatch(/[\n\r]/);
    expect(got).toContain("admin login");
  });

  it.each(["a\tb", "a\x00b", "a\x1bb", "a\x7fb"])("removes control characters from %j", (in_) => {
    expect(value(in_)).toBe("ab");
  });

  it("keeps printable unicode", () => {
    const in_ = "/søk/café/日本";
    expect(value(in_)).toBe(in_);
  });

  it("truncates with an ellipsis marker", () => {
    const got = value("x".repeat(256 * 3));
    // Go counts BYTES; "x" is one byte each, so the cap is byte-based.
    expect(Buffer.byteLength(got, "utf8")).toBeLessThanOrEqual(256 + Buffer.byteLength("…"));
    expect(got.endsWith("…")).toBe(true);
  });

  it.each(["/v1/conversations", "GET", "127.0.0.1:54321", ""])("leaves %j unchanged", (in_) => {
    expect(value(in_)).toBe(in_);
  });
});
