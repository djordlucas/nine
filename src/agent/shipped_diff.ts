// Port of internal/agent/shipped_diff.go.

/**
 * diffHunks is the Go port of the sandbox's nine:diff hunks(): a line-level LCS
 * diff rendered as unified-diff hunks. added/removed count the changed lines;
 * text is the unified diff body; truncated marks a capped diff.
 */
interface diffResult {
  added: number;
  removed: number;
  text: string;
  truncated: boolean;
}

interface diffOp {
  kind: number; // ' ' context, '-' removed, '+' added
  line: string;
}

/** diffHunks computes the unified diff of a and b. */
export function diffHunks(a: string, b: string): diffResult {
  const maxLines = 200_000; // a 50 MB file cannot be diffed into a chat message anyway
  let al = a.split("\n");
  let bl = b.split("\n");
  const trunc = al.length > maxLines || bl.length > maxLines;
  if (trunc) {
    if (al.length > maxLines) {
      al = al.slice(0, maxLines);
    }
    if (bl.length > maxLines) {
      bl = bl.slice(0, maxLines);
    }
  }

  // LCS dynamic programming with a memory guard: the table is O(n*m).
  const maxCells = 64 << 20;
  if (al.length * bl.length > maxCells) {
    return { added: bl.length, removed: al.length, text: fallbackDiff(al, bl), truncated: true };
  }

  const n = al.length;
  const m = bl.length;
  const lcs: Int32Array[] = [];
  for (let i = 0; i <= n; i++) {
    lcs.push(new Int32Array(m + 1));
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (al[i] === bl[j]) {
        lcs[i]![j] = lcs[i + 1]![j + 1]! + 1;
      } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
        lcs[i]![j] = lcs[i + 1]![j]!;
      } else {
        lcs[i]![j] = lcs[i]![j + 1]!;
      }
    }
  }

  const ops: diffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (al[i] === bl[j]) {
      ops.push({ kind: 0x20, line: al[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      ops.push({ kind: 0x2d, line: al[i]! }); // '-'
      i++;
    } else {
      ops.push({ kind: 0x2b, line: bl[j]! }); // '+'
      j++;
    }
  }
  while (i < n) {
    ops.push({ kind: 0x2d, line: al[i]! });
    i++;
  }
  while (j < m) {
    ops.push({ kind: 0x2b, line: bl[j]! });
    j++;
  }

  const ctx = 3;
  let sb = "";
  let added = 0;
  let removed = 0;
  for (const h of splitHunks(ops, ctx)) {
    for (const o of h) {
      if (o.kind === 0x2b) {
        added++;
        sb += "+" + o.line + "\n";
      } else if (o.kind === 0x2d) {
        removed++;
        sb += "-" + o.line + "\n";
      } else {
        sb += " " + o.line + "\n";
      }
    }
    sb += "\n";
  }
  return { added, removed, text: sb.replace(/\n+$/, ""), truncated: trunc };
}

function fallbackDiff(a: string[], b: string[]): string {
  let sb = "";
  for (const l of a) {
    sb += "-" + l + "\n";
  }
  for (const l of b) {
    sb += "+" + l + "\n";
  }
  return sb.replace(/\n+$/, "");
}

/** splitHunks groups ops into runs of changes with ctx lines of surrounding context merged in. */
function splitHunks(ops: diffOp[], ctx: number): diffOp[][] {
  const changed = ops.map((o) => o.kind !== 0x20);
  const hunks: diffOp[][] = [];
  let i = 0;
  while (i < ops.length) {
    if (!changed[i]) {
      i++;
      continue;
    }
    const start = Math.max(0, i - ctx);
    let j = i;
    while (j < ops.length && changed[j]) {
      j++;
    }
    // extend through context to absorb a following change within ctx lines
    for (;;) {
      let next = -1;
      for (let k = j; k < Math.min(ops.length, j + ctx + 1); k++) {
        if (changed[k]) {
          next = k;
          break;
        }
      }
      if (next < 0) {
        break;
      }
      while (j < next) {
        j++;
      }
    }
    const end = Math.min(ops.length, j + ctx);
    hunks.push(ops.slice(start, end));
    i = end;
  }
  return hunks;
}
