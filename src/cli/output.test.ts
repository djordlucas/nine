import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clip,
  printGoals,
  printNotifications,
  printStatus,
  printWorkflows,
  shortID,
  type Writer,
} from "./output.js";
import {
  loadConversationID,
  parseVerboseFlag,
  saveConversationID,
} from "./commands.js";
import type { StatusInfo } from "../protocol/index.js";

function bufWriter(): { w: Writer; out: () => string } {
  let s = "";
  return { w: { write: (c: string | Uint8Array) => { s += c; } }, out: () => s };
}

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});
function freshHome(): string {
  const h = mkdtempSync(path.join(os.tmpdir(), "nine-home-"));
  homes.push(h);
  return h;
}

// Truncating free text by byte offset corrupts anything outside ASCII: the
// cut lands mid-rune and the terminal renders a replacement character. Goal
// descriptions and workflow names are written by a model or a user, so
// non-ASCII is ordinary input, not an edge case.
describe("clip", () => {
  it("never produces invalid UTF-16 surrogates or overlong output", () => {
    const inputs = [
      "日本語のゴールの説明でありこれは非常に長いテキストです",
      "Überwachung — Sicherheitsprüfung für alle Abhängigkeiten im Repository",
      "🎯 monitor the repository for security issues and triage new CVEs daily",
      "é".repeat(100),
      "ascii only, comfortably longer than the forty character limit imposed",
    ];
    for (const in_ of inputs) {
      for (const max of [1, 2, 3, 4, 8, 12, 40, 52]) {
        const got = clip(in_, max);
        // A JS string is UTF-16: an invalid cut would leave a lone surrogate.
        expect(got, JSON.stringify(in_)).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
        expect(got).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
        expect([...got].length).toBeLessThanOrEqual(max);
      }
    }
  });

  it("keeps short strings whole", () => {
    for (const s of ["", "short", "日本語", "exactly-ten"]) {
      expect(clip(s, 40)).toBe(s);
    }
  });

  it("marks truncation with exactly max runes", () => {
    const got = clip("a description that is definitely longer than the limit", 20);
    expect(got.endsWith("...")).toBe(true);
    expect([...got].length).toBe(20);
  });
});

// shortID replaced `id[:8]`, which panicked on anything shorter. The id comes
// from the daemon over the wire, so a malformed or truncated one took the
// whole CLI down rather than printing a short id.
describe("shortID", () => {
  it("does not panic on short input", () => {
    for (const s of ["", "a", "abc", "1234567", "12345678", "123456789"]) {
      const got = shortID(s, 8);
      expect([...got].length).toBeLessThanOrEqual(8);
      if (s.length <= 8) expect(got, s).toBe(s);
    }
  });

  // An ID column has never carried an ellipsis; keeping that exact is what
  // makes this a bug fix rather than an output change.
  it("has no ellipsis", () => {
    const got = shortID("0f2a1b3c-4d5e-6f70-8901-234567890abc", 12);
    expect(got).not.toContain(".");
    expect(got).toBe("0f2a1b3c-4d5");
  });
});

describe("printGoals", () => {
  it("renders rows", () => {
    const { w, out } = bufWriter();
    printGoals(
      w,
      JSON.stringify({
        goals: [
          { id: "goal-1", description: "monitor the repo", status: "active" },
          { id: "goal-2", description: "keep deps fresh", status: "paused" },
        ],
      }),
    );
    for (const want of ["ID", "STATUS", "DESCRIPTION", "goal-1", "active", "monitor the repo", "paused"]) {
      expect(out()).toContain(want);
    }
  });

  // An empty list and malformed JSON must both say so rather than print a
  // header over nothing, or panic.
  it("handles empty and malformed input", () => {
    for (const raw of [JSON.stringify({ goals: [] }), "{}", "not json", ""]) {
      const { w, out } = bufWriter();
      printGoals(w, raw);
      expect(out(), raw).toContain("no goals");
    }
  });

  it("keeps a non-ascii description valid", () => {
    const { w, out } = bufWriter();
    printGoals(
      w,
      JSON.stringify({
        goals: [
          {
            id: "g1",
            description: "日本語のゴールの説明でありこれは非常に長いテキストです",
            status: "active",
          },
        ],
      }),
    );
    expect(out()).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});

describe("printWorkflows", () => {
  it("renders steps", () => {
    const { w, out } = bufWriter();
    printWorkflows(
      w,
      JSON.stringify({
        workflows: [
          {
            id: "wf-1",
            name: "migrate to gRPC",
            status: "active",
            steps: [
              { id: "s1", label: "audit endpoints", status: "done" },
              { id: "s2", label: "define protobufs", status: "pending" },
            ],
          },
        ],
      }),
    );
    for (const want of ["wf-1", "migrate to gRPC", "audit endpoints", "done", "define protobufs", "pending"]) {
      expect(out()).toContain(want);
    }
  });

  it("handles empty and malformed input", () => {
    for (const raw of [JSON.stringify({ workflows: [] }), "nonsense"]) {
      const { w, out } = bufWriter();
      printWorkflows(w, raw);
      expect(out(), raw).toContain("no workflows");
    }
  });
});

describe("printNotifications", () => {
  it("attributes empty agent ids to nine", () => {
    const { w, out } = bufWriter();
    printNotifications(
      w,
      JSON.stringify({
        notifications: [
          { agent_id: "sec-watch", message: "found a CVE", created_at: "2026-08-19T10:00:00Z" },
          { agent_id: "", message: "from the daemon itself", created_at: "2026-08-19T11:00:00Z" },
        ],
      }),
    );
    const got = out();
    expect(got).toContain("sec-watch");
    expect(got).toContain("found a CVE");
    // An empty agent id is the daemon speaking; it must be labelled, not blank.
    expect(got).toContain("nine");
  });
});

// A short agent id must not take the CLI down. This is the case that used to
// panic on `sa.ID[:8]`.
describe("printStatus", () => {
  it("handles short ids", () => {
    const { w, out } = bufWriter();
    const info: StatusInfo = {
      uptime: "1h",
      agents: [
        { id: "ab", role: "orchestrator" },
        { id: "0f2a1b3c-4d5e-6f70", name: "atlas", role: "pursue" },
      ],
      sub_agents: [
        { id: "xy", description: "a short-id sub-agent" },
        { id: "", description: "no id at all" },
      ],
      plugins: [],
    };
    printStatus(w, info);
    const got = out();
    for (const want of ["1h", "ab", "atlas", "a short-id sub-agent"]) {
      expect(got).toContain(want);
    }
  });
});

describe("parseVerboseFlag", () => {
  it.each([
    [[], false, false],
    [["--verbose"], true, false],
    [["-v"], true, false],
    [["--wrong"], false, true],
    [["extra-arg"], false, true],
  ] as Array<[string[], boolean, boolean]>)("%j → %s err=%s", (args, want, wantErr) => {
    const [got, err] = parseVerboseFlag(args);
    expect(err !== null).toBe(wantErr);
    expect(got).toBe(want);
  });
});

// `nine send` without --id continues the last conversation, which only works
// if the id round-trips through disk. A silent failure here looks like Nine
// forgetting the conversation, with no error anywhere.
describe("conversation id state", () => {
  it("round-trips through the home dir", async () => {
    const home = freshHome();
    process.env.HOME = home;
    try {
      expect(await loadConversationID()).toBe("");

      await saveConversationID("agent-42");
      expect(await loadConversationID()).toBe("agent-42");

      // Overwriting replaces rather than appends.
      await saveConversationID("agent-99");
      expect(await loadConversationID()).toBe("agent-99");
    } finally {
      delete process.env.HOME;
    }
  });

  // A trailing newline is what an operator gets from `echo id > ~/.nine/…`,
  // and it must not become part of the id — the daemon would report no such
  // conversation.
  it("trims whitespace on load", async () => {
    const home = freshHome();
    process.env.HOME = home;
    try {
      const dir = path.join(home, ".nine");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(dir, "last-conversation"), "  agent-7\n\n", { mode: 0o600 });
      expect(await loadConversationID()).toBe("agent-7");
    } finally {
      delete process.env.HOME;
    }
  });

  // The state file holds a conversation id, which is not secret but is not
  // other users' business either; the directory it lives in is the
  // operator's.
  it("is not world readable", async () => {
    const home = freshHome();
    process.env.HOME = home;
    try {
      await saveConversationID("agent-1");
      const p = path.join(home, ".nine", "last-conversation");
      expect(existsSync(p)).toBe(true);
      const perm = statSync(p).mode & 0o777;
      expect(perm & 0o077, perm.toString(8)).toBe(0);
    } finally {
      delete process.env.HOME;
    }
  });
});
