// Port of internal/cli/help.go.
import { readFileSync } from "node:fs";
import { isatty } from "node:tty";
import { fileURLToPath } from "node:url";

import { CLI } from "./commands.js";
import { patchClass } from "../util/patch.js";

// nine/docs embeds docs/usage.md at build time (docs.Usage). Like the docindex
// port, which reads the same tree via DirFs over ../../docs/, this reads
// usage.md from the repo's docs/ directory.
const Usage = readFileSync(fileURLToPath(new URL("../../docs/usage.md", import.meta.url)), "utf8");

declare module "./commands.js" {
  interface CLI {
    help(): Promise<Error | null>;
    writeMarkdown(md: string): Promise<Error | null>;
  }
}

// Help renders the CLI usage reference. The source is docs/usage.md, embedded at
// build time (see package docs), so the help text can never drift from the docs.
patchClass(() => CLI, "help", async function (this: CLI,): Promise<Error | null> {
  return this.writeMarkdown(Usage);
});

// writeMarkdown writes md to Out. When Out is a terminal the Markdown is
// rendered with ANSI styling; otherwise it is written verbatim, so piping or
// redirecting yields clean, greppable text.
patchClass(() => CLI, "writeMarkdown", async function (this: CLI, md: string): Promise<Error | null> {
  const out = this.out as unknown as { fd?: unknown; columns?: unknown };
  if (typeof out?.fd === "number" && isatty(out.fd)) {
    try {
      const rendered = await renderMarkdown(md, terminalWidth(out));
      this.out.write(rendered);
      return null;
    } catch {
      // Fall through to raw output if rendering fails for any reason.
    }
  }
  this.out.write(md);
  return null;
});

// renderMarkdown styles Markdown for the terminal, auto-selecting a light/dark
// theme and wrapping to the given width.
//
// Wanted npm package: a glamour equivalent ("glamour" / "marked-terminal").
// Until it is a dependency this throws, and writeMarkdown falls back to the
// raw Markdown — the same fallback Go performs when glamour's Render fails.
async function renderMarkdown(_md: string, _width: number): Promise<string> {
  throw new Error("markdown terminal rendering is not available in the TS port (wanted npm package: glamour)");
}

// terminalWidth returns a sensible wrap width for the output, capped at 100
// columns so long lines stay readable on very wide terminals. It falls back to
// 80 when the size can't be determined.
function terminalWidth(out: { columns?: unknown }): number {
  const w = typeof out.columns === "number" ? out.columns : 0; // term.GetSize
  if (w <= 0) {
    return 80;
  }
  if (w > 100) {
    return 100;
  }
  return w;
}
