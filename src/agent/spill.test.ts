import { describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { DefaultMaxOutputTokens } from "./dispatcher.js";
import {
  SpillPathPrefix,
  clipHead,
  clipTail,
  spilledPreviewChars,
  spillPreview,
} from "./spill.js";

// bigOutput returns a string of n copies of a marker, long enough to exceed
// the dispatcher's cap.
function bigOutput(n: number, marker: string): string {
  return marker.repeat(n);
}

// spyDispatcher registers a handler returning out under the name "big".
function spyDispatcher(out: string): Dispatcher {
  const d = new Dispatcher();
  d.injectHandler("big", () => out);
  return d;
}

// maxPreviewOverhead bounds the fixed cost of the banner + elision marker, on
// top of the head/tail slices that total the cap. It is deliberately
// generous: the banner earns its size by being explicit and imperative
// about which tools to call, which is what makes a model actually retrieve
// the rest instead of guessing (adr/tool-output-spill.md §3). The bound
// exists to stop that from drifting, not to keep it minimal.
const maxPreviewOverhead = 1024;

describe("spill", () => {
  it("stores the full output and returns the path", async () => {
    const full = bigOutput(DefaultMaxOutputTokens * 4, "x") + "TAIL-MARKER";
    const d = spyDispatcher(full);

    let gotTool = "";
    let gotOutput = "";
    d.setSpill((_signal, tool: string, output: string) => {
      gotTool = tool;
      gotOutput = output;
      return "spill/a1/big-dead.txt";
    });

    const res = await d.dispatch(undefined, "big", undefined);
    expect(gotTool).toBe("big");
    expect(gotOutput.length).toBe(full.length);
    expect(res.truncated).toBe(true);
    expect(res.spillPath).toBe("spill/a1/big-dead.txt");
    expect([...full].length).toBeGreaterThan(0);
    expect(res.outputChars).toBe([...full].length);
    // The preview must name the spill path so the model can read it back.
    expect(res.output).toContain("spill/a1/big-dead.txt");
  });

  // The tail of a long output is where errors and totals live; a head-only
  // cut would drop it. This is the behavioral difference from plain
  // truncation.
  it("keeps head and tail in the preview", async () => {
    const full = "HEAD-MARKER" + bigOutput(DefaultMaxOutputTokens * 4, "x") + "TAIL-MARKER";
    const d = spyDispatcher(full);
    d.setSpill(() => "spill/a1/big-dead.txt");

    const res = await d.dispatch(undefined, "big", undefined);
    expect(res.output).toContain("HEAD-MARKER");
    expect(res.output).toContain("TAIL-MARKER"); // the reason head+tail exists
  });

  // A successful spill keeps only a SMALL preview: the remainder is
  // retrievable, so context spent on it is waste — and, at 8 KB of uniform
  // data, actively drowns the task.
  it("keeps the preview small when spilled", async () => {
    const full = bigOutput(DefaultMaxOutputTokens * 40, "x");
    const d = spyDispatcher(full);
    d.setSpill(() => "spill/a1/big-dead.txt");

    const res = await d.dispatch(undefined, "big", undefined);
    const over = res.output.length - spilledPreviewChars;
    expect(over).toBeLessThanOrEqual(maxPreviewOverhead);
    // And it must be well under the full cap — that is the point.
    expect(res.output.length).toBeLessThan(DefaultMaxOutputTokens * 4);
  });

  // When the spill FAILS the data really is discarded, so the full cap
  // applies — keeping as much as possible is right there.
  it("keeps the full cap when the spill fails", async () => {
    const full = bigOutput(DefaultMaxOutputTokens * 40, "x");
    const d = spyDispatcher(full);
    d.setSpill(() => {
      throw new Error("store down");
    });

    const res = await d.dispatch(undefined, "big", undefined);
    expect(res.output.length).toBeGreaterThanOrEqual(DefaultMaxOutputTokens * 4);
  });

  // A cap lowered below the spilled preview size must still be respected —
  // the preview can never be larger than the cap it is replacing.
  it("never lets the preview exceed a lowered cap", async () => {
    const full = bigOutput(4000, "x");
    const d = spyDispatcher(full);
    d.setMaxOutputTokens(100); // 400 chars, below spilledPreviewChars
    d.setSpill(() => "spill/a1/big-dead.txt");

    const res = await d.dispatch(undefined, "big", undefined);
    expect(res.output.length - 400).toBeLessThanOrEqual(maxPreviewOverhead);
  });

  it("falls back to truncation when the sink fails", async () => {
    const full = bigOutput(DefaultMaxOutputTokens * 4, "x") + "TAIL";
    const d = spyDispatcher(full);
    d.setSpill(() => {
      throw new Error("store is down");
    });

    const res = await d.dispatch(undefined, "big", undefined);
    expect(res.truncated).toBe(true);
    expect(res.spillPath).toBe("");
    expect(res.output).toContain("[output truncated]");
  });

  // Without a sink registered the dispatcher must behave exactly as it did
  // before spilling existed.
  it("truncates as before with no sink", async () => {
    const full = bigOutput(DefaultMaxOutputTokens * 4, "x") + "TAIL";
    const res = await spyDispatcher(full).dispatch(undefined, "big", undefined);
    expect(res.truncated).toBe(true);
    expect(res.output.endsWith("[output truncated]")).toBe(true);
    expect(res.spillPath).toBe("");
  });

  it("leaves under-cap output untouched", async () => {
    const out = "small enough";
    const res = await spyDispatcher(out).dispatch(undefined, "big", undefined);
    expect(res.output).toBe(out);
    expect(res.truncated).toBe(false);
    expect(res.spillPath).toBe("");
    expect(res.outputChars).toBe(0);
  });

  // Slicing an over-cap output at a byte offset must not split a multi-byte
  // rune — the old truncation could, producing a broken observation.
  it("is rune-safe", async () => {
    // "é" is two bytes, so a naive byte cut lands mid-rune for some lengths.
    const full = "é".repeat(DefaultMaxOutputTokens * 4);
    const d = spyDispatcher(full);
    d.setSpill(() => "spill/a1/big-dead.txt");

    const res = await d.dispatch(undefined, "big", undefined);
    expect(res.output).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(res.output).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it("setMaxOutputTokens raises and lowers the cap", async () => {
    const full = bigOutput(200, "x"); // 200 chars
    const d = spyDispatcher(full);
    d.setMaxOutputTokens(10); // 40 chars

    const res = await d.dispatch(undefined, "big", undefined);
    expect(res.truncated).toBe(true);

    const d2 = spyDispatcher(full);
    d2.setMaxOutputTokens(0); // ignored
    const res2 = await d2.dispatch(undefined, "big", undefined);
    expect(res2.truncated).toBe(false); // keeps the default
  });

  describe("clipHead/clipTail boundaries", () => {
    const s = "héllo wörld";
    it("never splits a rune or overruns n", () => {
      for (let n = 0; n <= s.length + 2; n++) {
        const head = clipHead(s, n);
        expect(Buffer.byteLength(head, "utf8"), `clipHead(${n})`).toBeLessThanOrEqual(n);
        expect(head).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
        const tail = clipTail(s, n);
        expect(Buffer.byteLength(tail, "utf8"), `clipTail(${n})`).toBeLessThanOrEqual(n);
        expect(tail).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
      }
      expect(clipHead(s, s.length + 5)).toBe(s);
      expect(clipTail(s, s.length + 5)).toBe(s);
    });
  });

  it("SpillPathPrefix ends in / so prefix matching cannot catch a sibling", () => {
    expect(SpillPathPrefix.endsWith("/")).toBe(true);
  });

  it("example: SetSpill", async () => {
    const d = new Dispatcher();
    d.injectHandler("fetch", () => "data ".repeat(4000));
    d.setSpill((_signal, tool: string) => "spill/demo/" + tool + "-01.txt");

    const res = await d.dispatch(undefined, "fetch", undefined);
    expect(`${res.spillPath} ${res.truncated}`).toBe("spill/demo/fetch-01.txt true");
  });

  // The notice is the only instruction a model gets at the moment its output
  // is cut, so it must name a tool that exists and can serve the window it
  // describes. read_file reads spills now; file_fetch is on its way out.
  it("names read_file in the banner", () => {
    const notice = spillPreview("x".repeat(5000), 400, "spill/agent-1/tool-abcd.txt");
    expect(notice).toContain("read_file");
    expect(notice).not.toContain("file_fetch");
    expect(notice).toContain("file_search_text");
  });
});
