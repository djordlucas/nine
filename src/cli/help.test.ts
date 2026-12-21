import { describe, expect, it } from "vitest";
import { CLI } from "./commands.js";
import "./help.js";
import type { Writer } from "./output.js";
import type { Config } from "../config/index.js";

function buf(): { w: Writer; out: () => string } {
  let s = "";
  return { w: { write: (c: string | Uint8Array) => { s += c; } }, out: () => s };
}

function newCLI(): { c: CLI; out: () => string; errOut: () => string } {
  const o = buf();
  const e = buf();
  const c = new CLI({ out: o.w, err: e.w });
  return { c, out: o.out, errOut: e.out };
}

const cfg = {} as Config;

describe("help", () => {
  // When Out is not a terminal, Help writes the embedded usage.md verbatim so
  // piped output stays clean.
  it("writes raw markdown when not a terminal", async () => {
    const { c, out } = newCLI();
    expect(await c.help()).toBeNull();
    const usage = out();
    expect(usage).toContain("# CLI usage");
    expect(usage).toContain("nine help");
  });

  // help, --help and -h all render the usage reference rather than opening a
  // conversation.
  it.each(["help", "--help", "-h"])("run(%s) prints the usage reference", async (arg) => {
    const { c, out } = newCLI();
    expect(await c.run([arg], cfg)).toBeNull();
    expect(out()).toContain("# CLI usage");
  });

  // With no arguments, nine prints the usage, which points to the web UI; and
  // attach, removed with the terminal UI, is refused rather than sent as a
  // message.
  it("bare run prints the usage; attach is refused", async () => {
    const { c, out } = newCLI();
    expect(await c.run([], cfg)).toBeNull();
    const got = out();
    expect(got).toContain("# CLI usage");
    expect(got).toContain("web UI");

    const err = await c.run(["attach", "abc"], cfg);
    expect(err).not.toBeNull();
    expect(err!.message).toContain("web UI");
  });

  // A flag-shaped first argument is treated as a mistyped command — help on
  // stdout, an error note on stderr — instead of being sent as a message
  // (which would require a daemon and hang the test).
  it("an unknown flag shows help rather than sending a message", async () => {
    const { c, out, errOut } = newCLI();
    expect(await c.run(["--nope"], cfg)).toBeNull();
    expect(errOut()).toContain("unknown command: --nope");
    expect(out()).toContain("# CLI usage");
  });
});
