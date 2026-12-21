import { describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerRunAgent, registerRunAgents } from "./register_subagents.js";

describe("run_agent / run_agents registration", () => {
  it("both tools take effect on one dispatcher", async () => {
    const d = new Dispatcher();

    registerRunAgent(d, () => "single");
    registerRunAgents(d, () => [{ task: "t", result: "multi", err: null }]);

    const single = await d.dispatch(undefined, "run_agent", { task: "t" });
    expect(single.output).toBe("single");

    const multi = await d.dispatch(undefined, "run_agents", { tasks: [{ task: "t" }] });
    expect(multi.output).not.toBe("");
  });
});
