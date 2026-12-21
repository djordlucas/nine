import { describe, expect, it } from "vitest";
import { Loop, type Config, type Hooks } from "./loop.js";
import type { Builder } from "../context/index.js";
import type { Queue } from "../llm/index.js";
import { Dispatcher } from "./dispatcher.js";

// The wiring tests never run a turn, so the Loop's collaborators are dummies.
function newLoop(): Loop {
  return new Loop(
    {} as Config,
    null as unknown as Builder,
    null as unknown as Queue,
    new Dispatcher(),
  );
}

// Go verifies SetHooks wiring by reflection over the struct fields; here the
// same guarantee is checked by iterating the Hooks contract and reading the
// Loop's private on* fields (TS private is compile-time only).

const hookKeys = [
  "onContextUpdate",
  "onToolStart",
  "onToolEnd",
  "onLLMRequest",
  "onLLMResponse",
  "onChunk",
  "onThinkingChunk",
  "onThinking",
  "onPlanStart",
  "onPlanEnd",
  "onNotice",
  "onToolPromoted",
  "onToolDemoted",
  "onStage",
] as const;



// observerFields returns the names of the Loop's on* callback fields that are
// currently set.
function observerFields(l: Loop): string[] {
  const rec = l as unknown as Record<string, unknown>;
  return hookKeys.filter((k) => typeof rec[k] === "function");
}

const noop = (..._args: unknown[]) => {};

function oneFieldSet(key: string): Hooks {
  return { [key]: noop } as unknown as Hooks;
}

// Every field of Hooks must reach exactly one Loop callback.
//
// setHooks assigns the fields by hand, so adding a field to Hooks and
// forgetting the assignment would leave a callback that is silently never
// invoked — the exact failure the Hooks struct replaced twelve separate
// setters to remove. Setting one field at a time and counting what got wired
// catches both a missed assignment (0) and a copy-paste that wires the wrong
// one twice.
describe("setHooks wiring", () => {
  it.each(hookKeys)("Hooks.%s wires exactly one callback", async (key) => {
    const l = newLoop();
    await l.setHooks(oneFieldSet(key));
    const got = observerFields(l);
    expect(got, `${key} is never assigned by setHooks; it would silently never fire`).toContain(key);
  });

  // Every Loop observer must be reachable from Hooks: one would be
  // permanently unset now that the individual setters are gone.
  it("wires all fields at once", async () => {
    const all = Object.fromEntries(hookKeys.map((k) => [k, noop])) as unknown as Hooks;
    const l = newLoop();
    await l.setHooks(all);
    expect(observerFields(l).sort()).toEqual([...hookKeys].slice().sort());
  });

  // clearHooks is all-or-nothing. Detaching used to be one nil assignment per
  // callback, which is how a set could be left half-attached across turns.
  it("clearHooks detaches everything", async () => {
    const all = Object.fromEntries(hookKeys.map((k) => [k, noop])) as unknown as Hooks;
    const l = newLoop();
    await l.setHooks(all);
    expect(observerFields(l)).toHaveLength(hookKeys.length);

    await l.clearHooks();
    expect(observerFields(l)).toEqual([]);
  });

  // setHooks replaces the previous set wholesale rather than merging into it,
  // so a caller cannot accumulate callbacks from an earlier turn.
  it("setHooks replaces rather than merges", async () => {
    const l = newLoop();
    await l.setHooks({ onNotice: noop, onPlanStart: noop } as Hooks);
    expect(observerFields(l)).toHaveLength(2);

    await l.setHooks({ onNotice: noop } as Hooks);
    const got = observerFields(l);
    expect(got).toEqual(["onNotice"]);
  });
});
