// Port of internal/cli (package barrel). One Go file → one TS file; the CLI
// class itself is declared in commands.ts (port of commands.go) and the
// subcommand methods in the sibling files hang off it the same way the
// memory package's Store methods do: interface merging via `declare module`
// plus prototype assignment. This barrel re-exports every module so
// cmd/nine/main.ts can `import { newCLI } from "../../cli/index.js"`.
//
// The small fmt stand-ins below live here (not in a fmt.go, which does not
// exist in Go) because every cli file needs them; they are function
// declarations, so the circular import through this barrel is safe — ESM
// hoists function declarations before any module body runs.

// TS2307 until the sibling agents land commands.ts / output.ts / api.ts / trace.ts.
export * from "./commands.js";
export * from "./output.js";
export * from "./api.js";
export * from "./trace.js";
export * from "./agents.js";
export * from "./archive.js";
export * from "./backup.js";
export * from "./board.js";
export * from "./grants.js";
export * from "./help.js";
export * from "./mcp.js";
export * from "./plugins.js";
export * from "./processes.js";
export * from "./restore.js";
export * from "./sessions.js";
export * from "./skills.js";
export * from "./topics.js";

/** The slice of io.Writer / NodeJS.WritableStream the CLI prints through. */
export interface WriteLike {
  write(chunk: string | Uint8Array): unknown;
}

/**
 * goSprintf is the package's fmt.Sprintf stand-in. It supports the verbs the
 * CLI uses (s d q t v w f c, %%, flags "-", width including `*` from an
 * argument, and `.precision`) — enough for the table layouts, which rely on
 * `%-*s` width-from-data columns.
 */
export function goSprintf(format: string, ...args: unknown[]): string {
  let i = 0;
  return format.replace(
    /%([-+0 ]*)(\*|\d+)?(?:\.(\d+))?([a-zA-Z%])/g,
    (_m, flags: string, width: string | undefined, prec: string | undefined, verb: string) => {
      if (verb === "%") return "%";
      let w: number | undefined;
      if (width === "*") {
        // Go: a negative *-width means left-align with the absolute width.
        let v = Number(args[i++]);
        if (v < 0) {
          flags += "-";
          v = -v;
        }
        w = v;
      } else if (width !== undefined) {
        w = parseInt(width, 10);
      }
      const p = prec !== undefined ? parseInt(prec, 10) : undefined;
      const v = args[i++];
      let s: string;
      switch (verb) {
        case "s":
          s = typeof v === "string" ? v : String(v);
          break;
        case "d":
          s = String(Math.trunc(Number(v)));
          break;
        case "q":
          // Go %q on a string is a double-quoted literal; JSON.stringify
          // matches for the names/keys this package quotes.
          s = JSON.stringify(typeof v === "string" ? v : String(v));
          break;
        case "t":
          s = v ? "true" : "false";
          break;
        case "v":
        case "w":
          s = v instanceof Error ? v.message : String(v);
          break;
        case "f":
          s = Number(v).toFixed(p ?? 6);
          break;
        case "c":
          s = typeof v === "number" ? String.fromCharCode(v) : String(v);
          break;
        default:
          s = String(v);
          break;
      }
      // Go's fmt measures width in runes, not UTF-16 units, so padding counts
      // runes too (a CJK id column aligns like the Go binary).
      if (w !== undefined) {
        const runes = [...s].length;
        if (runes < w) {
          const padChar = flags.includes("0") && !flags.includes("-") ? "0" : " ";
          const pad = padChar.repeat(w - runes);
          s = flags.includes("-") ? s + pad : pad + s;
        }
      }
      return s;
    },
  );
}

/** goFprint is fmt.Fprintf: format then write, no newline added. */
export function goFprint(out: WriteLike, format: string, ...args: unknown[]): void {
  out.write(goSprintf(format, ...args));
}

/** goFprintln is fmt.Fprintln: operands separated by spaces, newline appended. */
export function goFprintln(out: WriteLike, ...args: unknown[]): void {
  out.write(args.map((a) => (typeof a === "string" ? a : goSprintf("%v", a))).join(" ") + "\n");
}

/** goErrText renders an error the way err.Error() does in Go. */
export function goErrText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** asError coerces a caught unknown to Error (Go error interface). */
export function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}
import { applyPatches } from "../util/patch.js"; applyPatches();
