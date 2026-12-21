import { describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerGoRun } from "./register_gorun.js";

describe("go_run", () => {
  it("compiles and runs through the seams", async () => {
    const d = new Dispatcher();
    registerGoRun(
      d,
      async (_signal, src: string): Promise<[Uint8Array, string]> => {
        if (!src.includes("package main")) {
          throw new Error("compile got source without package main");
        }
        return [new Uint8Array(new TextEncoder().encode("wasm-bytes")), "wasip1"];
      },
      (_signal, wasm: Uint8Array, format: string) => {
        expect(new TextDecoder().decode(wasm)).toBe("wasm-bytes");
        expect(format).toBe("wasip1");
        return "hello from wasm\n";
      },
    );

    const cr = await d.dispatch(undefined, "go_run", { source: "package main\nfunc main(){}" });
    expect(cr.output).toContain("hello from wasm");
  });

  it("refuses with nil seams", async () => {
    const d = new Dispatcher();
    registerGoRun(d, null, null);
    await expect(d.dispatch(undefined, "go_run", { source: "package main" })).rejects.toThrow();
  });
});
