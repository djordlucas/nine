import { describe, expect, it } from "vitest";
import { build, embedderFunc } from "./embedder.js";

// R-EMB.2: providers are constructible from [embeddings] config; `none`
// disables ranking (null embedder), and the default/keyword produce a usable
// vector with no network.
describe("build dispatch", () => {
  it.each([
    { provider: "", wantNil: false }, // default → keyword
    { provider: "keyword", wantNil: false }, // explicit keyword
    { provider: "none", wantNil: true }, // disables ranking
    { provider: "ollama", wantNil: false }, // constructed (no network call at build time)
  ])("$provider", ({ provider, wantNil }) => {
    const e = build(provider, "", "http://localhost:11434");
    expect(e === null).toBe(wantNil);
  });
});

// The default and "keyword" providers are the built-in embedder and produce a
// deterministic, non-empty vector without any network access.
describe("keyword embedder is usable offline", () => {
  it.each(["", "keyword"])("%s produces a non-empty vector", async (p) => {
    const e = build(p, "", "");
    expect(e).not.toBeNull();
    const v = await e!.embed(undefined, "hello world");
    expect(v.length).toBeGreaterThan(0);
  });
});

describe("embedderFunc", () => {
  it("adapts a plain function to the interface", async () => {
    let called = false;
    const e = embedderFunc(async (_signal, _text) => {
      called = true;
      return [1, 2, 3];
    });
    const v = await e.embed(undefined, "x");
    expect(called).toBe(true);
    expect(v).toEqual([1, 2, 3]);
  });
});
