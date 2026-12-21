import { describe, expect, it } from "vitest";
import { CLI, nearestCommand, parseTraceFlags } from "./commands.js";
import "./help.js";
import "./topics.js";
import type { Config } from "../config/index.js";

const cfg = {} as Config;

// A single mistyped word close to a real command (e.g. `staus`) is reported
// as an error with a suggestion and the usage reference — not silently sent
// as a message (which would need a daemon and hang the test).
describe("typo suggestions", () => {
  it.each([
    ["staus", "status"],
    ["stauts", "status"],
    ["contex", "context"],
  ])("run(%s) suggests %s", async (arg, want) => {
    let out = "";
    let errOut = "";
    const c = new CLI({
      out: { write: (x: string | Uint8Array) => { out += x; } },
      err: { write: (x: string | Uint8Array) => { errOut += x; } },
    });
    expect(await c.run([arg], cfg)).toBeNull();
    expect(errOut).toContain("unknown command: " + arg);
    expect(errOut).toContain("did you mean");
    expect(errOut).toContain(want);
    expect(out).toContain("# CLI usage");
  });

  // The typo/message boundary: real typos resolve to a command, while genuine
  // one-word messages that don't resemble any command do not (so
  // `nine <message>` still works).
  it("nearestCommand draws the boundary", () => {
    const typos: Record<string, string> = {
      staus: "status", // one insertion
      stauts: "status", // transposition (distance 2)
      halp: "help", // one substitution
      contex: "context", // one deletion
      hi: "", // too short
      banana: "", // a real message, not a command
      deploy: "", // 2 edits from "replay" but different first letter
      reset: "", // unrelated word, not close to any command
    };
    for (const [arg, want] of Object.entries(typos)) {
      const [got, ok] = nearestCommand(arg);
      if (want === "") {
        expect(ok, arg).toBe(false);
      } else {
        expect(ok, arg).toBe(true);
        expect(got, arg).toBe(want);
      }
    }
  });
});

// `nine stop` with no id returns a usage error rather than acting on anything.
it("run(stop) without an id is a usage error", async () => {
  const c = new CLI({ out: { write: () => {} }, err: { write: () => {} } });
  const err = await c.run(["stop"], cfg);
  expect(err).not.toBeNull();
  expect(err!.message).toContain("usage: nine stop");
});

// parseTraceFlags consumes args off the front rather than walking them by
// index, so "--turn" eating the argument after it is the case most worth
// pinning: the flags must work in any order, and "--turn" at the very end
// must be an error rather than an out-of-range read.
describe("parseTraceFlags", () => {
  it.each([
    ["no flags", [], 0, false, ""],
    ["sub-agents alone", ["--sub-agents"], 0, true, ""],
    ["turn with separate value", ["--turn", "3"], 3, false, ""],
    ["turn with equals", ["--turn=3"], 3, false, ""],
    ["both, turn first", ["--turn", "2", "--sub-agents"], 2, true, ""],
    ["both, sub-agents first", ["--sub-agents", "--turn", "2"], 2, true, ""],
    ["both, equals form", ["--sub-agents", "--turn=7"], 7, true, ""],
    ["turn without a value", ["--turn"], 0, false, "--turn requires a value"],
    ["turn without a value, after another flag", ["--sub-agents", "--turn"], 0, false, "--turn requires a value"],
    ["turn value is not a number", ["--turn", "x"], 0, false, 'invalid --turn value "x"'],
    ["equals value is not a number", ["--turn=x"], 0, false, 'invalid --turn value "x"'],
    ["unknown flag", ["--nope"], 0, false, "unexpected argument: --nope"],
    ["the value of --turn is not treated as a flag", ["--turn", "--sub-agents"], 0, false, 'invalid --turn value "--sub-agents"'],
  ] as Array<[string, string[], number, boolean, string]>)(
    "%s",
    (name, args, wantTurn, wantSubAgents, wantErr) => {
      const [turn, subAgents, err] = parseTraceFlags(args);
      if (wantErr !== "") {
        expect(err, name).not.toBeNull();
        expect(err!.message, name).toContain(wantErr);
        return;
      }
      expect(err, name).toBeNull();
      expect(turn, name).toBe(wantTurn);
      expect(subAgents, name).toBe(wantSubAgents);
    },
  );
});
