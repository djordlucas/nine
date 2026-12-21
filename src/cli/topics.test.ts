import { describe, expect, it } from "vitest";
import { CLI } from "./commands.js";
import "./topics.js"; // installs docs/spec on CLI
import type { Writer } from "./output.js";
import type { Config } from "../config/index.js";

function newCLI(): { c: CLI; out: () => string } {
  let s = "";
  const w: Writer = {
    write: (chunk: string | Uint8Array) => {
      s += chunk;
    },
  };
  const c = new CLI({ out: w, err: w });
  return { c, out: () => s };
}

const cfg = {} as Config;

describe("docs/spec topics", () => {
  // `nine docs` (no topic) lists topics with their titles.
  it("lists topics", async () => {
    const { c, out } = newCLI();
    expect(await c.docs("")).toBeNull();
    const got = out();
    expect(got).toContain("nine docs <topic>");
    // A known topic and its extracted title should both appear.
    expect(got).toContain("workflows");
    expect(got).toContain("Workflows");
  });

  // A single documentation topic renders verbatim (raw Markdown to a
  // non-terminal buffer).
  it("renders a topic", async () => {
    const { c, out } = newCLI();
    expect(await c.docs("hitl")).toBeNull();
    expect(out()).toContain("# Human-in-the-loop");
  });

  // The nested spec/contracts tree resolves by short name and explicit path.
  it("resolves spec contracts by short name and path", async () => {
    for (const name of ["event-journal", "contracts/event-journal", "contracts/event-journal.md"]) {
      const { c, out } = newCLI();
      expect(await c.spec(name), name).toBeNull();
      expect(out(), name).toContain("session event journal");
    }
  });

  // ROADMAP is excluded from both the listing and resolution.
  it("hides ROADMAP", async () => {
    const { c, out } = newCLI();
    expect(await c.docs("")).toBeNull();
    expect(out()).not.toContain("ROADMAP");

    for (const name of ["ROADMAP", "ROADMAP.md"]) {
      const err = await newCLI().c.docs(name);
      expect(err, name).not.toBeNull();
      expect(err!.message).toContain("unknown docs topic");
    }
  });

  // An unknown topic is an error that points back at the listing.
  it("errors on an unknown topic", async () => {
    const err = await newCLI().c.docs("does-not-exist");
    expect(err).not.toBeNull();
    expect(err!.message).toContain("unknown docs topic");
  });

  // The dispatcher wires `docs`/`spec` with and without a topic argument.
  it("dispatches docs/spec from run", async () => {
    const cases: Array<[string[], string]> = [
      [["docs"], "nine docs <topic>"],
      [["spec"], "nine spec <topic>"],
      [["spec", "wire-protocol"], "wire protocol"],
    ];
    for (const [args, want] of cases) {
      const { c, out } = newCLI();
      expect(await c.run(args, cfg), JSON.stringify(args)).toBeNull();
      expect(out(), JSON.stringify(args)).toContain(want);
    }
  });
});
