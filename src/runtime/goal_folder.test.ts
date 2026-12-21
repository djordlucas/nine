import { describe, expect, it } from "vitest";

import { GoalFolder } from "./goal_folder.js";

// Port of internal/runtime/goal_folder_test.go.
describe("GoalFolder", () => {
  it("slugs the description and appends the id's start", () => {
    const cases: Array<{ id: string; description: string; want: string }> = [
      { id: "1eb9e2c3-8630-4a71-875b-01d5e1d674bb", description: "Keep yourself updated on news about Canada", want: "goals/keep-yourself-updated-on-news-about-cana-1eb9e2c3/" },
      { id: "3564d21b-7824-4aa1-ba8d-20ff335108fe", description: "JavaScript & WASM: news!", want: "goals/javascript-wasm-news-3564d21b/" },
      { id: "g1", description: "Été — café", want: "goals/t-caf-g1/" },
      { id: "9f13b80d-4e15-4bd1-a5cc-6776ee51aae4", description: "!!!", want: "goals/9f13b80d/" },
      { id: "tidy-notes", description: "Keep notes tidy", want: "goals/keep-notes-tidy-tidy-notes/" },
    ];
    for (const c of cases) {
      expect(GoalFolder(c.id, c.description), `${c.id} ${c.description}`).toBe(c.want);
    }
  });
});
