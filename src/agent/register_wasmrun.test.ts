import { describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerWasmRun, type WasmRunDeps, type WasmToolRun } from "./register_wasmrun.js";

const enc = (s: string) => new TextEncoder().encode(s);

describe("wasm_run", () => {
  it("compiles, pushes and runs a source tool", async () => {
    const d = new Dispatcher();
    let pushedSource = "";
    let pushedFormat = "";
    let ranHash = "";
    let ranInput = "";
    let ranCaller = "";
    let ranAllowed: string[] | null = null;
    const deps: WasmRunDeps = {
      compile: async (_signal, source: string) => [enc("wasm-bytes-for:" + source), "wasip1"],
      push: async (_signal, _author, source, _module, format) => {
        pushedSource = source;
        pushedFormat = format;
        return "abc123hash";
      },
      pull: async (_signal: unknown, hash: string) => {
        expect(hash).toBe("abc123hash");
        return [enc("module"), "wasip1"];
      },
      run: async (_signal, run: WasmToolRun) => {
        ranHash = run.hash;
        ranInput = run.input;
        ranCaller = run.caller;
        ranAllowed = run.allowed;
        return "tool output";
      },
    };
    registerWasmRun(d, deps, async () => ["session-9", ["read_file", "gap_report"]]);

    const out = await d.dispatch(undefined, "wasm_run", { source: "package main", input: '{"x":1}' });
    expect(out.output).toContain("tool output");
    expect(out.output).toContain("abc123hash");
    expect(pushedSource).toBe("package main");
    expect(pushedFormat).toBe("wasip1");
    expect(ranHash).toBe("abc123hash");
    expect(ranInput).toBe('{"x":1}');
    expect(ranCaller).toBe("session-9");
    expect(ranAllowed).toHaveLength(2);
  });

  it("runs by hash and refuses the invalid shapes", async () => {
    const d = new Dispatcher();
    const deps: WasmRunDeps = {
      compile: null,
      push: async () => "h",
      pull: async (_signal: unknown, hash: string) => {
        if (hash === "deadbeef") throw new Error("context deadline exceeded");
        return [enc("m"), "wasip1"];
      },
      run: async () => "ok",
    };
    registerWasmRun(d, deps, null);

    // No source and no hash: refusal.
    await expect(d.dispatch(undefined, "wasm_run", {})).rejects.toThrow();

    // Hash flow works.
    const out = await d.dispatch(undefined, "wasm_run", { hash: "cafe" });
    expect(out.output).toContain("ok");

    // Pull failure surfaces.
    await expect(d.dispatch(undefined, "wasm_run", { hash: "deadbeef" })).rejects.toThrow();

    // Source without a compile seam refuses.
    const d2 = new Dispatcher();
    registerWasmRun(d2, { ...deps, compile: null }, null);
    await expect(d2.dispatch(undefined, "wasm_run", { source: "x" })).rejects.toThrow();
  });

  it("refuses when unavailable", async () => {
    const d = new Dispatcher();
    registerWasmRun(d, { compile: null, push: null, pull: null, run: null }, null);
    await expect(d.dispatch(undefined, "wasm_run", { hash: "x" })).rejects.toThrow();
  });
});
