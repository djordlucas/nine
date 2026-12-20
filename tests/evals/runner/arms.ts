// Ported from tests/evals/runner/arms.go.
//
// An arm is a tool-exposition mode a live run compares
// (adr/deferred-tool-schemas.md §7.1). Each case runs once per requested arm,
// with the arm set as a session.config override, so a case that passes in one
// arm and fails in another is a regression the mode caused.
//
// The Go methods on Case (PinnedArms, PinnedArm, ApplicableArms, withArm) are
// ported as standalone functions taking the case as their first argument, so
// this file only needs Case as a type (no runtime import cycle with case.ts).
import type { Case } from "./case.js";

// ArmKey is the session.config key an arm sets, as [context] tool_exposition.
export const ArmKey = "context.tool_exposition";

// ArmRanked advertises the pinned tools and the best-ranked rest with their
// schemas: the default.
export const ArmRanked = "ranked";

// ArmDeferred advertises a resident set and lists the other tools by name.
export const ArmDeferred = "deferred";

// ArmHybrid is deferred plus the few indexed tools best-ranked against the
// turn's request, advertised with their schemas.
export const ArmHybrid = "hybrid";

// knownArmsMap is the Go package-level `knownArms` var (the exported KnownArms()
// function takes the `knownArms` name here, so the map is named knownArmsMap —
// case.ts imports it under that name).
export const knownArmsMap: Record<string, boolean> = { [ArmRanked]: true, [ArmDeferred]: true, [ArmHybrid]: true };

// sizeKeys are the session.config keys an arm's size sets: "ranked:10" runs
// ranked with tool_top_n 10, "hybrid:5" hybrid with hybrid_picks 5. Deferred
// has no size.
const sizeKeys: Record<string, string> = { [ArmRanked]: "context.tool_top_n", [ArmHybrid]: "context.hybrid_picks" };

// atoi mimics strconv.Atoi: the whole string must be a base-10 integer with an
// optional sign; anything else is an error (null here).
function atoi(s: string): number | null {
  if (!/^[+-]?\d+$/.test(s)) return null;
  const n = Number.parseInt(s, 10);
  return Number.isSafeInteger(n) ? n : null; // Go errors on overflow
}

// splitArm splits an arm into its mode and its size, 0 when it has none.
function splitArm(arm: string): [mode: string, size: number] {
  const idx = arm.indexOf(":"); // strings.Cut at the first ":"
  if (idx < 0) return [arm, 0];
  const mode = arm.slice(0, idx);
  const n = arm.slice(idx + 1);
  return [mode, atoi(n) ?? 0]; // Go: size, _ = strconv.Atoi(n) — error leaves 0
}

// knownArms returns the arms a run can request, sorted (Go KnownArms).
export function knownArms(): string[] {
  return Object.keys(knownArmsMap).sort();
}

// parseArms parses NINE_EVAL_ARMS: comma-separated arm names, each a mode with
// an optional size ("ranked:10"). Empty means one unnamed arm, the configured
// default, so a plain run costs what it did — returned as undefined (Go's nil
// slice, which omitempty drops on the wire).
export function parseArms(s: string): string[] | undefined {
  let arms: string[] | undefined;
  for (const raw of s.split(",")) {
    const a = raw.trim();
    if (a === "") continue;
    const idx = a.indexOf(":");
    const mode = idx < 0 ? a : a.slice(0, idx);
    const n = idx < 0 ? "" : a.slice(idx + 1);
    const sized = idx >= 0;
    if (!knownArmsMap[mode]) {
      throw new Error(`unknown arm ${JSON.stringify(a)} (known: ${knownArms().join(", ")})`);
    }
    if (sized) {
      if ((sizeKeys[mode] ?? "") === "") {
        throw new Error(`arm ${JSON.stringify(a)}: ${mode} takes no size`);
      }
      const size = atoi(n);
      if (size === null || size <= 0) {
        throw new Error(`arm ${JSON.stringify(a)}: the size must be a positive integer`);
      }
    }
    if (arms?.includes(a)) {
      throw new Error(`arm ${JSON.stringify(a)} listed twice`);
    }
    (arms ??= []).push(a);
  }
  return arms;
}

// pinnedArms returns the arms the case sets in its own session.config: one
// name, or a list of them for a case that tests behavior several modes share
// (deferred and hybrid both index). A case pins arms when it tests behavior
// the others do not have. Empty when the case pins none (Go's nil slice, as
// an empty array — case.ts reads .length directly). (Go: (*Case).PinnedArms.)
export function pinnedArms(c: Case): string[] {
  // Go indexes c.Session.Config even when the map is nil (a nil map read is
  // the zero value), hence the optional chaining.
  const v: unknown = c.session?.config?.[ArmKey];
  if (typeof v === "string") {
    return [v];
  }
  if (Array.isArray(v)) {
    // Go has separate []any and []string cases; both are just arrays here.
    const arms: string[] = [];
    for (const a of v) {
      if (typeof a === "string") arms.push(a);
    }
    return arms;
  }
  return [];
}

// pinnedArm returns the first arm the case pins, or "": the one it runs in
// when no arms are requested. (Go: (*Case).PinnedArm.)
export function pinnedArm(c: Case): string {
  const arms = pinnedArms(c);
  return arms.length > 0 ? arms[0] ?? "" : "";
}

// applicableArms returns the arms the case runs in: every requested arm, or
// only the requested ones whose mode it pins. No requested arms is a single
// unnamed run, in the case's first pinned arm if it has one.
// (Go: (*Case).ApplicableArms.)
export function applicableArms(c: Case, requested: string[]): string[] {
  const pinned = pinnedArms(c);
  if (requested.length === 0) {
    return [""];
  }
  if (pinned.length === 0) {
    return requested;
  }
  const arms: string[] = [];
  for (const a of requested) {
    const [mode] = splitArm(a);
    if (pinned.includes(mode)) {
      arms.push(a);
    }
  }
  return arms;
}

// withArm returns a copy of c that runs in arm, its size set when it has one;
// "" runs it in its first pinned arm, or leaves it as it is.
// (Go: (*Case).withArm.)
export function withArm(c: Case, arm: string): Case {
  if (arm === "") {
    arm = pinnedArm(c);
  }
  const [mode, size] = splitArm(arm);
  if (mode === "" || (c.session?.config?.[ArmKey] === mode && size === 0)) {
    return c;
  }
  // Go: cp := *c — a shallow struct copy; only Session.Config is replaced
  // (with a clone, allocated when the original is nil). Case is an interface,
  // so the copy is a plain shallow clone.
  const cp: Case = { ...c };
  const config: Record<string, unknown> = { ...(c.session?.config ?? {}) };
  cp.session = { ...c.session, config };
  config[ArmKey] = mode;
  if (size > 0) {
    config[sizeKeys[mode] ?? ""] = size; // Go: a missing key writes to ""
  }
  return cp;
}
