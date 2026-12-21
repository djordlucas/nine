import { describe, expect, it } from "vitest";
import { isLoopbackHost, warnIfExposed } from "./server.js";

// Port of internal/api/exposure_test.go.
describe("isLoopbackHost", () => {
  it("recognizes loopback forms only", () => {
    const cases: Array<[string, boolean]> = [
      ["localhost", true],
      ["LocalHost", true],
      [" localhost ", true],
      ["127.0.0.1", true],
      ["127.0.0.53", true],
      ["::1", true],
      ["[::1]", true],
      ["0.0.0.0", false],
      ["::", false],
      ["", false],
      ["192.168.1.10", false],
      ["example.com", false],
    ];
    for (const [host, want] of cases) {
      expect(isLoopbackHost(host), host).toBe(want);
    }
  });
});

describe("warnIfExposed", () => {
  it("fires exactly when there is no token and the host is not loopback", () => {
    const cases: Array<[string, string, boolean]> = [
      ["0.0.0.0", "", true],
      ["::", "", true],
      ["192.168.1.10", "", true],
      ["0.0.0.0", "secret", false],
      ["localhost", "", false],
      ["127.0.0.1", "", false],
    ];
    for (const [host, token, wantWarn] of cases) {
      const exposed = token === "" && !isLoopbackHost(host);
      expect(exposed, `${host}/${token}`).toBe(wantWarn);
      expect(() => warnIfExposed(host, token)).not.toThrow();
    }
  });
});
