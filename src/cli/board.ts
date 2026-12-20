// Port of internal/cli/board.go.
import { type Config } from "../config/index.js";
import { CLI } from "./commands.js";
import "./processes.js"; // installs dialDaemon on CLI
import { goErrText, goFprint, goFprintln } from "./index.js";
import { patchClass } from "../util/patch.js";

declare module "./commands.js" {
  interface CLI {
    board(cfg: Config): Promise<Error | null>;
    boardShow(cfg: Config, id: string): Promise<Error | null>;
    boardCreate(cfg: Config, title: string, spec: string, role: string): Promise<Error | null>;
    boardEdit(cfg: Config, id: string, flags: Record<string, string>, clearClaim: boolean): Promise<Error | null>;
    boardDelete(cfg: Config, id: string): Promise<Error | null>;
  }
}

// Board prints the board: the shared task queue (adr/orchestrator-board.md).
patchClass(() => CLI, "board", async function (this: CLI, cfg: Config): Promise<Error | null> {
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    const tasks = await cl.boardList("");
    if (tasks.length === 0) {
      goFprintln(this.out, "The board is empty.");
      return null;
    }
    let idW = "ID".length;
    let titleW = "TITLE".length;
    for (const t of tasks) {
      idW = Math.max(idW, t.id.length);
      titleW = Math.max(titleW, oneLine(t.title).length);
    }
    goFprint(this.out, "%-*s %-*s %-9s %-10s %s\n", idW, "ID", titleW, "TITLE", "STATUS", "POSTED BY", "CLAIMED BY");
    for (const t of tasks) {
      goFprint(this.out, "%-*s %-*s %-9s %-10s %s\n",
        idW, t.id, titleW, oneLine(t.title), t.status, t.posted_by, orDash(t.claimed_by ?? ""));
    }
    return null;
  } catch (e) {
    return new Error(`list board: ${goErrText(e)}`, { cause: e });
  } finally {
    done();
  }
});

// BoardShow prints one task in full, result included.
patchClass(() => CLI, "boardShow", async function (this: CLI, cfg: Config, id: string): Promise<Error | null> {
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    const t = await cl.boardGet(id);
    goFprint(this.out, "id:         %s\n", t.id);
    goFprint(this.out, "title:      %s\n", t.title);
    goFprint(this.out, "status:     %s\n", t.status);
    goFprint(this.out, "posted by:  %s (source %s, depth %d)\n", t.posted_by, t.source, t.depth);
    if (t.role !== undefined && t.role !== "") {
      goFprint(this.out, "role:       %s\n", t.role);
    }
    goFprint(this.out, "claimed by: %s\n", orDash(t.claimed_by ?? ""));
    goFprint(this.out, "created:    %s\n", t.created_at);
    if (t.claimed_at !== undefined && t.claimed_at !== "") {
      goFprint(this.out, "claimed:    %s\n", t.claimed_at);
    }
    if (t.finished_at !== undefined && t.finished_at !== "") {
      goFprint(this.out, "finished:   %s\n", t.finished_at);
    }
    if (t.spec !== undefined && t.spec !== "") {
      goFprint(this.out, "spec:\n%s\n", t.spec);
    }
    if (t.result !== undefined && t.result !== "") {
      goFprint(this.out, "result:\n%s\n", t.result);
    }
    return null;
  } finally {
    done();
  }
});

// BoardCreate posts a task as the operator; role names the leaf role the
// worker runs as (adr/agents-concept.md A6), "" for the worker's own.
patchClass(() => CLI, "boardCreate", async function (this: CLI, cfg: Config, title: string, spec: string, role: string): Promise<Error | null> {
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    const t = await cl.boardCreate(title, spec, role, 0, "");
    goFprint(this.out, "posted %s (%s)\n", t.id, t.status);
    return null;
  } finally {
    done();
  }
});

// BoardEdit patches one task as the operator. Flags: --title --spec --status
// --result --clear-claim.
patchClass(() => CLI, "boardEdit", async function (this: CLI, cfg: Config, id: string, flags: Record<string, string>, clearClaim: boolean): Promise<Error | null> {
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    const patch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(flags)) {
      patch[k] = v;
    }
    if (clearClaim) {
      patch["clear_claim"] = true;
    }
    if (Object.keys(patch).length === 0) {
      return new Error("nothing to edit: pass --title/--spec/--status/--result/--priority/--role/--clear-claim");
    }
    const t = await cl.boardUpdate(id, patch);
    goFprint(this.out, "updated %s (%s)\n", t.id, t.status);
    return null;
  } finally {
    done();
  }
});

// BoardDelete removes one task as the operator.
patchClass(() => CLI, "boardDelete", async function (this: CLI, cfg: Config, id: string): Promise<Error | null> {
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    await cl.boardDelete(id);
    goFprint(this.out, "deleted %s\n", id);
    return null;
  } finally {
    done();
  }
});

// oneLine and orDash are package-internal helpers in Go (board.go), exported
// here so sibling cli modules (agents.go) can use them.
export function oneLine(s: string): string {
  const i = s.indexOf("\n");
  return i >= 0 ? s.slice(0, i) : s;
}

export function orDash(s: string): string {
  if (s === "") {
    return "-";
  }
  return s;
}
