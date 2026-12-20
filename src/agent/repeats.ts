// Port of internal/agent/repeats.go.

// Repeated calls: a model that has lost track of what it already did — its
// context full, its earlier calls cut — may make the same call again and
// again within one turn. A goal session was journaled calling goal_get 13
// times with the same arguments in one turn, each call another model request
// over a full context. The loop counts identical calls that return the same
// result: from RepeatNoticeAt on, the result says so, and at RepeatStopAt the
// turn ends.

/** RepeatNoticeAt is the identical call, with the same result, whose observation tells the model the result will not change. */
export const RepeatNoticeAt = 3;

/** RepeatStopAt is the identical call, with the same result, that ends the turn. */
export const RepeatStopAt = 5;

/**
 * repeatGuard counts, within one turn, the calls of each tool with each input
 * that returned the same observation as the one before.
 */
export class repeatGuard {
  seen: Map<string, repeatRun> | null = null;

  /**
   * note records a call and returns how many times in a row this tool, with
   * this input, has returned this observation. A different observation starts
   * the count again: a call whose result changes is not stuck.
   */
  note(name: string, input: unknown, observation: string): number {
    this.seen ??= new Map<string, repeatRun>();
    const key = name + "\x00" + canonicalJSON(input);
    const r = this.seen.get(key);
    if (r === undefined || r.observation !== observation) {
      this.seen.set(key, { n: 1, observation });
      return 1;
    }
    r.n++;
    return r.n;
  }
}

interface repeatRun {
  n: number;
  observation: string;
}

/** canonicalJSON compacts input so whitespace does not make two calls differ. */
function canonicalJSON(input: unknown): string {
  try {
    // Go json.Compact on the RawMessage bytes: re-stringify the parsed value
    // (key order preserved), which drops insignificant whitespace.
    return JSON.stringify(typeof input === "string" ? JSON.parse(input) : input);
  } catch {
    return String(input);
  }
}

/** repeatNotice is appended to the observation of a repeated call. */
export function repeatNotice(name: string, n: number): string {
  return (
    `Note: this is call ${n} of ${name} with the same arguments this turn, and it returned the same result ` +
    "as before. Calling it again will not change it. Use what you already have, take a different action, or answer now; " +
    `at ${RepeatStopAt} identical calls the turn ends.`
  );
}

/**
 * RepeatStopPrefix begins the answer of a turn that ended on a repeated call,
 * which reflection's digest counts.
 */
export const RepeatStopPrefix = "Stopped this turn:";

/** repeatStopAnswer is the turn's answer when it ends on a repeated call. */
export function repeatStopAnswer(name: string, n: number): string {
  return `${RepeatStopPrefix} ${name} was called ${n} times with the same arguments and kept returning the same result.`;
}
