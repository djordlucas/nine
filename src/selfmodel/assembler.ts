/**
 * Package selfmodel assembles a dynamic self-description for the agent each turn.
 *
 * Port of internal/selfmodel/assembler.go.
 */
import { log } from "../util/logger.js";
import type { Embedder } from "../embed/embedder.js";
import type { Store } from "../memory/db.js";
import type { VectorResult } from "../memory/vectors.js";

/**
 * Keys are the self/ keys every turn's self-model block carries, in its
 * order. Another self/ key is stored and reachable with memory_get, but
 * nothing puts it in front of the model.
 */
export const Keys: string[] = ["self/identity", "self/persona", "self/capabilities", "self/learned"];

/**
 * Assembler builds a SystemSelf block from live data: loaded tool names,
 * KV-stored self-knowledge, and vector-ranked relevant skills.
 */
export class Assembler {
  private store: Store;
  private embedder: Embedder | null;
  private getTools: () => string[];
  private runtime: string;

  constructor(store: Store, embedder: Embedder | null, getTools: () => string[], runtime: string) {
    this.store = store;
    this.embedder = embedder;
    this.getTools = getTools;
    this.runtime = runtime;
  }

  /**
   * Build assembles and returns the self-model block. queryVec is the embedding
   * of the current user message; null disables semantic skill ranking.
   */
  async build(_signal: AbortSignal | undefined, queryVec: number[] | null): Promise<string> {
    let sb = "";

    // Environment
    const tools = this.getTools();
    sb += "## Environment\n";
    if (tools.length > 0) {
      sb += `Tools (${tools.length}): ${tools.join(", ")}\n`;
    }
    if (this.runtime !== "") {
      sb += `Runtime: ${this.runtime}\n`;
    }

    // Self-knowledge from KV.
    //
    // `self/persona` is here for a packaged instance (adr/personality-pattern.md
    // §4): a bootstrap file's `[persona]` section lands there, and a key nothing
    // reads would make the section decorative. It is absent on a stock
    // deployment, and an absent key costs a lookup and no context.
    for (const key of Keys) {
      const val = await this.store.kvGetString(key);
      if (val !== "") {
        sb += "\n## " + key + "\n";
        sb += val + "\n";
      }
    }

    // Relevant skills (only when a query vector is available)
    if (queryVec != null && queryVec.length > 0) {
      const skills = await this.querySkills(queryVec);
      if (skills !== null && skills.length > 0) {
        sb += "\n## Relevant skills\n";
        for (const s of skills) {
          sb += "- " + s + "\n";
        }
      }
    }

    return sb;
  }

  private async querySkills(queryVec: number[]): Promise<string[] | null> {
    let results: VectorResult[];
    try {
      results = await this.store.vectorQuery("skills", queryVec, 3);
    } catch (err) {
      // Degrade rather than fail — a turn without the skills section is far
      // better than no turn — but say so. Silently returning nil made a broken
      // vector store look exactly like "no skills matched", which is the state
      // this system spends most of its time in and would never be questioned.
      log.warn("self-model skill query failed; omitting the skills section", "err", err);
      return null;
    }
    const out: string[] = [];
    for (const r of results) {
      out.push(r.key);
    }
    return out;
  }
}

/**
 * New creates an Assembler.
 *   - store is used to read KV keys and query skill vectors.
 *   - embedder is used for semantic skill ranking; null disables the skills section.
 *   - getTools returns the current list of loaded tool names (called each turn).
 *   - runtime describes where the daemon is running (config.RuntimeLabel), shown
 *     in the Environment block. It is passed in rather than detected here: the
 *     answer cannot change while the process runs, so probing the filesystem on
 *     every turn was both wasted work and environment detection living inside
 *     prompt assembly. Empty omits the line rather than guessing.
 */
export function newAssembler(
  store: Store,
  embedder: Embedder | null,
  getTools: () => string[],
  runtime: string,
): Assembler {
  return new Assembler(store, embedder, getTools, runtime);
}
