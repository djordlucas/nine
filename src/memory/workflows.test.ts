import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import "./workflows.js";

// Port of internal/memory/workflows_test.go. Store-level round-trip for the
// workflow methods (the sqlWorkflowRepo adapter behind workflow.Service).
describe("workflow create, get, list, update", () => {
  it("round-trips and auto-closes when every step is done", async () => {
    const store = await openTestStore();

    const cr = store.workflowCreate("agent-1", "ship feature", ["design", "build"]);
    expect(cr.id).not.toBe("");
    expect(cr.steps).toHaveLength(2);

    const wf = store.workflowGet(cr.id);
    expect(wf.name).toBe("ship feature");
    expect(wf.status).toBe("active");
    expect(wf.agent_id).toBe("agent-1");

    // Listed for its agent.
    const list = store.workflowList("agent-1");
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe(cr.id);

    // Completing every step auto-closes the workflow as done.
    for (const st of cr.steps) {
      store.workflowUpdate(cr.id, st.id, "done", "ok", "");
    }
    expect(store.workflowGet(cr.id).status).toBe("done");
  });

  it("cancel skips pending, fails running and cancels the workflow", async () => {
    const store = await openTestStore();
    const cr = store.workflowCreate("agent-2", "wf", ["a", "b"]);

    store.workflowUpdate(cr.id, cr.steps[0]!.id, "running", "", "");
    expect(store.workflowCancel(cr.id)).not.toBe(0);
    expect(store.workflowGet(cr.id).status).toBe("cancelled");
  });
});
