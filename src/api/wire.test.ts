import { describe, expect, it } from "vitest";
import { decodeList, parseStoredTime, toGoalInfo, toNotification, toWorkflowInfo, type wireGoal, type wireNotification, type wireStep, type wireWorkflow } from "./wire.js";

// Port of internal/api/wire_test.go.
describe("decodeList", () => {
  it("unwraps the single-key envelope", () => {
    const raw = `{"goals":[{"id":"g1","description":"ship it","status":"active"}]}`;
    const [rows, err] = decodeList<wireGoal>(raw, "goals");
    expect(err).toBeNull();
    expect(rows).toHaveLength(1);
    expect(rows![0]!.id).toBe("g1");
    expect(rows![0]!.description).toBe("ship it");
  });

  it("accepts a bare array", () => {
    const [rows, err] = decodeList<wireGoal>(`[]`, "goals");
    expect(err).toBeNull();
    expect(rows).toHaveLength(0);
  });

  it("returns null rows for an empty payload", () => {
    const [rows, err] = decodeList<wireGoal>("  ", "goals");
    expect(err).toBeNull();
    expect(rows).toBeNull();
  });

  it("errors when the envelope key is missing", () => {
    expect(decodeList<wireGoal>(`{"workflows":[]}`, "goals")[1]).not.toBeNull();
  });

  it("errors for malformed JSON", () => {
    expect(decodeList<wireGoal>(`not json`, "goals")[1]).not.toBeNull();
  });
});

describe("parseStoredTime", () => {
  it("parses fixed-width RFC3339 UTC micros", () => {
    const got = parseStoredTime("2026-08-04T12:34:56.123456Z");
    expect(got.toISOString()).toBe("2026-08-04T12:34:56.123Z");
  });

  it("yields an invalid (zero) Date for malformed values", () => {
    expect(parseStoredTime("2026-08-04 12:34:56").getTime()).toBe(0);
    expect(parseStoredTime("").getTime()).toBe(0);
  });
});

describe("toGoalInfo", () => {
  it("maps every field, parsing timestamps", () => {
    const got = toGoalInfo({
      id: "g1",
      description: "ship it",
      status: "active",
      parent_id: "p1",
      parent_type: "goal",
      subtree: ["g2"],
      created_at: "2026-08-04T12:34:56.123456Z",
      updated_at: "2026-08-05T12:34:56.123456Z",
    });

    expect(got.id).toBe("g1");
    expect(got.description).toBe("ship it");
    expect(got.status).toBe("active");
    expect(got.parent_id).toBe("p1");
    expect(got.subtree).toEqual(["g2"]);
    expect(got.created_at).toBeDefined();
    expect(got.updated_at).toBeDefined();
  });
});

describe("toWorkflowInfo", () => {
  it("summarises the step list", () => {
    const got = toWorkflowInfo({
      id: "w1",
      name: "deploy",
      status: "active",
      steps: [
        { id: "s1", label: "", status: "done", updated_at: "" },
        { id: "s2", label: "", status: "skipped", updated_at: "" },
        { id: "s3", label: "", status: "running", updated_at: "" },
        { id: "s4", label: "", status: "pending", updated_at: "" },
      ] as wireStep[],
    } as unknown as wireWorkflow);

    expect(got.steps).toBe(4);
    expect(got.completed_steps).toBe(2);
  });

  it("lists steps with their details, leaving unset fields out", () => {
    const got = toWorkflowInfo({
      id: "w1",
      steps: [
        { id: "s1", label: "fetch", status: "done", agent_id: "a1", result: "3 files", updated_at: "2026-10-18T10:00:00Z" },
        { id: "s2", label: "build", status: "failed", failure_reason: "no compiler", depends_on: ["s1"] },
      ] as wireStep[],
    } as unknown as wireWorkflow);

    expect(got.step_list).toHaveLength(2);
    const [first, second] = got.step_list!;
    expect(first!.label).toBe("fetch");
    expect(first!.result).toBe("3 files");
    expect(first!.agent_id).toBe("a1");
    expect(first!.updated_at).toBeDefined();
    expect(first!.failure_reason).toBeUndefined();
    expect(first!.depends_on).toBeUndefined();
    expect(second!.failure_reason).toBe("no compiler");
    expect(second!.depends_on).toEqual(["s1"]);
  });

  it("reports 0/0 with no steps", () => {
    const got = toWorkflowInfo({ id: "w1", steps: [] } as unknown as wireWorkflow);
    expect(got.steps).toBe(0);
    expect(got.completed_steps).toBe(0);
  });
});

describe("toNotification", () => {
  it("maps fields and parses created_at", () => {
    const got = toNotification({
      id: "n1",
      agent_id: "agent-7",
      message: "build failed",
      seen: true,
      created_at: "2026-08-04T12:34:56.123456Z",
    } as wireNotification);

    expect(got.id).toBe("n1");
    expect(got.agent_id).toBe("agent-7");
    expect(got.message).toBe("build failed");
    expect(got.seen).toBe(true);
    expect(got.created_at).toBeDefined();
  });
});
