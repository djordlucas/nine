// Port of internal/cli/topics.go.
import { docs, spec, type Bundle } from "../docindex/index.js";
import { CLI } from "./commands.js";
import "./help.js"; // installs writeMarkdown on CLI
import { goSprintf } from "./index.js";
import { patchClass } from "../util/patch.js";

declare module "./commands.js" {
  interface CLI {
    docs(name: string): Promise<Error | null>;
    spec(name: string): Promise<Error | null>;
    renderBundle(b: Bundle, name: string): Promise<Error | null>;
    listTopics(b: Bundle): Promise<Error | null>;
  }
}

// Docs renders a bundled documentation topic, or lists the topics when name is
// empty (`nine docs` vs `nine docs <topic>`). Addressing lives in docindex, so
// the CLI and the agent's doc tools resolve a topic name identically.
patchClass(() => CLI, "docs", async function (this: CLI, name: string): Promise<Error | null> {
  return this.renderBundle(docs(), name);
});

// Spec renders a bundled specification topic, or lists them when name is empty.
patchClass(() => CLI, "spec", async function (this: CLI, name: string): Promise<Error | null> {
  return this.renderBundle(spec(), name);
});

// renderBundle prints one topic's rendered Markdown, or the topic list when name
// is empty. An unknown name is an error that points back at the listing.
patchClass(() => CLI, "renderBundle", async function (this: CLI, b: Bundle, name: string): Promise<Error | null> {
  if (name === "") {
    return this.listTopics(b);
  }
  const [p, ok] = await b.resolve(name);
  if (!ok) {
    return new Error(`unknown ${b.cmd} topic ${JSON.stringify(name)}; run \`nine ${b.cmd}\` to list topics`);
  }
  let data: Uint8Array;
  try {
    data = await b.fs.readFile(p);
  } catch (e) {
    return new Error(`read ${p}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  return this.writeMarkdown(new TextDecoder().decode(data));
});

// listTopics writes the available topics with their titles, aligned in columns.
// The listing is plain text (not Markdown) so it stays readable when piped.
patchClass(() => CLI, "listTopics", async function (this: CLI, b: Bundle): Promise<Error | null> {
  const topics = await b.topics();
  let sb = ""; // strings.Builder
  sb += goSprintf("%s — run `nine %s <topic>`\n\n", b.desc, b.cmd);
  let width = 0;
  for (const t of topics) {
    if (t.name.length > width) {
      width = t.name.length;
    }
  }
  for (const t of topics) {
    if (t.title !== "") {
      sb += goSprintf("  %-*s  %s\n", width, t.name, t.title);
    } else {
      sb += goSprintf("  %s\n", t.name);
    }
  }
  this.out.write(sb);
  return null;
});
