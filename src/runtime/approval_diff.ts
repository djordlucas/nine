import type { Dispatcher } from "../agent/dispatcher.js";

// approvalDiffTools are the file tools whose approval prompt carries a diff
// instead of a path. A path tells a human which file is about to change; it
// does not tell them what the change is, which is the only question the gate
// actually asks them.
export const approvalDiffTools: Record<string, boolean> = {
  write_file: true,
  edit_file: true,
};

// maxApprovalDiffLines bounds what a prompt shows. An approval prompt a person
// has to scroll is one they stop reading, and a gate nobody reads is worse than
// no gate — it trains the reflex that defeats it.
const maxApprovalDiffLines = 40;

// approvalDiff renders the change a gated file tool would make, by running that
// tool's own preview.
//
// The preview is the tool's, deliberately: a second implementation in Go would
// be a second answer to "what will this do", and the one the human approves
// must be the one the tool then performs. Nothing is written — preview is the
// tool refusing to write — so this costs a call and no side effect.
//
// Returns "" when there is nothing useful to show, in which case the caller
// falls back to naming the path. A preview that fails must never block the
// approval: the human can still decide with less information, and a gate that
// errors is a tool that cannot run at all.
export async function approvalDiff(
  signal: AbortSignal | undefined,
  d: Dispatcher | null,
  toolName: string,
  args: unknown,
): Promise<string> {
  if (d === null || !approvalDiffTools[toolName]) {
    return "";
  }
  const previewArgs = withPreview(args);
  if (previewArgs === null) {
    return "";
  }
  let cr;
  try {
    cr = await d.dispatchPreview(signal, toolName, previewArgs);
  } catch {
    return "";
  }
  let p: { diff?: string; added_lines?: number; removed_lines?: number; exists?: boolean; truncated?: boolean };
  try {
    p = JSON.parse(cr.output);
  } catch {
    return "";
  }
  const diff = p.diff ?? "";
  const added = p.added_lines ?? 0;
  const removed = p.removed_lines ?? 0;
  const exists = p.exists ?? false;
  if (diff === "") {
    if (added === 0 && removed === 0 && exists) {
      return "No change: the file already holds this content.";
    }
    if (added > 0 || removed > 0) {
      // Too large to render, but the human still needs the scale of it:
      // "+2000 −1900" is a different decision from "+2 −1".
      return `+${added} −${removed} line(s), diff shortened`;
    }
    return "";
  }

  let lines = diff.split("\n");
  let clipped = false;
  if (lines.length > maxApprovalDiffLines) {
    lines = lines.slice(0, maxApprovalDiffLines);
    clipped = true;
  }
  let summary = `+${added} −${removed} line(s)`;
  if (clipped || p.truncated) {
    summary += ", diff shortened";
  }
  return summary + "\n" + lines.join("\n");
}

// withPreview copies args with preview set, so the gate never mutates the
// arguments the tool will actually be called with. Returns null when args is
// not an object.
export function withPreview(args: unknown): unknown | null {
  let obj: Record<string, unknown>;
  if (args === null || args === undefined || args === "") {
    obj = {};
  } else if (typeof args === "string") {
    try {
      obj = JSON.parse(args);
    } catch (err) {
      return null;
    }
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return null;
  } else if (typeof args === "object" && !Array.isArray(args)) {
    obj = { ...(args as Record<string, unknown>) };
  } else {
    return null;
  }
  obj["preview"] = true;
  return obj;
}
