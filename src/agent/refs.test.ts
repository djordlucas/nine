import { describe, expect, it } from "vitest";
import { Dispatcher, type HandlerFn } from "./dispatcher.js";
import { MaxRefBytes, refParams } from "./refs.js";
import type { ToolDef } from "../llm/index.js";

// refTool builds a dispatcher with one tool whose schema marks the named
// properties as refs, and a handler that records the arguments it received.
function refTool(schema: unknown): { d: Dispatcher; seen: () => unknown } {
  let seen: unknown;
  const handler: HandlerFn = (_signal, args) => {
    seen = args;
    return "ok";
  };
  const d = new Dispatcher();
  d.declareRefParams("consume", schema);
  d.injectHandler("consume", handler);
  return { d, seen: () => seen };
}

const refSchema = {
  type: "object",
  properties: {
    content: { type: "string", "x-nine-ref": true },
    label: { type: "string" },
  },
};

describe("ref params from schema", () => {
  it("indexes only marked properties", () => {
    expect(refParams(refSchema)).toEqual(["content"]);
    expect(refParams({ properties: { a: { type: "string" } } })).toEqual([]);
    // Unparseable schema: it must never make the dispatcher guess.
    expect(refParams("not json")).toEqual([]);
    expect(refParams(undefined)).toEqual([]);
    expect(refParams(null)).toEqual([]);
    // A non-bool marker is not an opt-in.
    expect(refParams({ properties: { a: { "x-nine-ref": "yes" } } })).toEqual([]);
  });
});

describe("ref expansion", () => {
  it("expands a marked ref into the handler args", async () => {
    const { d, seen } = refTool(refSchema);
    d.setRefResolver((_signal, path: string) => {
      if (path !== "spill/a1/http-01.txt") throw new Error("unexpected path " + path);
      return "THE FULL PAYLOAD";
    });

    await d.dispatch(undefined, "consume", {
      content: "spill/a1/http-01.txt",
      label: "keep me",
    });

    const got = seen() as { content: string; label: string };
    expect(got.content).toBe("THE FULL PAYLOAD");
    expect(got.label).toBe("keep me");
  });

  // The reason refs are declared rather than inferred: file_fetch's `path`
  // argument is genuinely a path, and expanding it would replace the path
  // with the file's contents and break the tool.
  it("leaves an unmarked path argument alone", async () => {
    const { d, seen } = refTool({ type: "object", properties: { path: { type: "string" } } });
    d.setRefResolver(() => {
      throw new Error("resolver must not be consulted for an unmarked property");
    });

    await d.dispatch(undefined, "consume", { path: "spill/a1/http-01.txt" });
    expect((seen() as { path: string }).path).toBe("spill/a1/http-01.txt");
  });

  it("fails the call when resolution fails", async () => {
    const { d } = refTool(refSchema);
    d.setRefResolver(() => {
      throw new Error("no stored file");
    });

    const err = await d
      .dispatch(undefined, "consume", { content: "spill/missing.txt" })
      .then(() => null, (e: unknown) => e);
    // The error the model sees must name the path so it can correct.
    expect((err as Error).message).toContain("spill/missing.txt");
  });

  it("rejects an oversize ref", async () => {
    const { d } = refTool(refSchema);
    d.setRefResolver(() => "x".repeat(MaxRefBytes + 1));

    const err = await d
      .dispatch(undefined, "consume", { content: "spill/huge.txt" })
      .then(() => null, (e: unknown) => e);
    expect(err).not.toBeNull();
    // The error should point at the paging alternative.
    expect((err as Error).message).toContain("read_file");
  });

  it("does not consult the resolver for absent or empty refs", async () => {
    const { d, seen } = refTool(refSchema);
    d.setRefResolver(() => {
      throw new Error("resolver consulted for an absent/empty ref");
    });

    for (const args of [{ label: "no ref here" }, { content: "", label: "x" }]) {
      await d.dispatch(undefined, "consume", args);
      expect(seen()).toEqual(args);
    }
  });

  it("passes refs through when no resolver is registered", async () => {
    const { d, seen } = refTool(refSchema);
    const args = { content: "spill/a1/http-01.txt" };
    await d.dispatch(undefined, "consume", args);
    expect(seen()).toEqual(args);
  });

  // The approval gate and post-call hooks must see the handle the model
  // chose, not the megabyte substituted behind it.
  it("shows the original args to approval and hooks", async () => {
    const { d } = refTool(refSchema);
    d.setRefResolver(() => "THE FULL PAYLOAD");

    let approvedArgs: unknown;
    let hookArgs: unknown;
    d.setApproval(["consume"], (_signal, _name, args) => {
      approvedArgs = args;
      return null;
    });
    d.addHook("consume", (_name, args) => {
      hookArgs = args;
    });

    const args = { content: "spill/a1/http-01.txt" };
    await d.dispatch(undefined, "consume", args);
    expect(approvedArgs).toEqual(args);
    expect(hookArgs).toEqual(args);
  });

  it("skips ref resolution when approval rejects", async () => {
    const { d } = refTool(refSchema);
    d.setRefResolver(() => {
      throw new Error("a rejected call must not read the ref");
    });
    d.setApproval(["consume"], () => new Error("denied"));

    const err = await d
      .dispatch(undefined, "consume", { content: "spill/a1/http-01.txt" })
      .then(() => null, (e: unknown) => e);
    expect(err).not.toBeNull();
  });

  it("leaves non-object args alone", async () => {
    const { d, seen } = refTool(refSchema);
    d.setRefResolver(() => "x");

    await d.dispatch(undefined, "consume", "a bare string");
    expect(seen()).toBe("a bare string");
  });
});

// A tool declares its refs in the same schema the model is shown, and the
// dispatcher indexes them when the tool registers.
describe("ref params indexing", () => {
  it("indexes at registration", () => {
    const d = new Dispatcher();
    d.declareRefParams("write_file", {
      type: "object",
      properties: {
        path: { type: "string" },
        content_ref: { type: "string", "x-nine-ref": true },
      },
    });
    expect(d.refParams["write_file"]).toEqual(["content_ref"]);
  });

  it("indexes from a tool def list", () => {
    const d = new Dispatcher();
    d.declareToolDefRefParams([{ name: "parse", input_schema: refSchema } as ToolDef]);
    expect(d.refParams["parse"]).toEqual(["content"]);
  });
});
