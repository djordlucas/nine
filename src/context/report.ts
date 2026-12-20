import type * as llm from "../llm/index.js";

/**
 * Report is a breakdown of an assembled context: how the token budget was spent
 * per priority section, plus the fully-assembled system prompt and messages for
 * verbose inspection. It is produced by Builder.buildReport and involves no LLM
 * call — only the same deterministic assembly the loop runs before each turn.
 *
 * It crosses the wire (the daemon's Context endpoint returns it as JSON), so
 * the property names are the Go json tags verbatim; `indexed`, `index_tokens`
 * and `picked` are omitempty there, hence optional here.
 */
export interface Report {
  budget: number;
  used: number;
  sections: Section[];
  system: string; // fully-assembled system prompt
  messages: llm.Message[] | null; // fully-assembled message list (Go nil slice marshals to null)
  // indexed names the tools a deferred loop listed in its index instead of
  // advertising. Empty when ranked or when the whole catalog is advertised.
  indexed?: string[];
  // index_tokens is the index's estimated size, part of the tools section.
  index_tokens?: number;
  // picked names the tools a deferred loop advertised because they ranked
  // best against the query (hybrid exposition).
  picked?: string[];
}

/**
 * Section is one priority band's contribution to the assembled context.
 * Wire field names are the Go json tags.
 */
export interface Section {
  name: string; // "system-core", "tools", "self-model", ...
  priority: string; // priority band label, e.g. "1", "2", "2.5"
  tokens: number; // tokens this section consumed (0 when dropped)
  included: boolean; // false when the section was dropped for budget
  detail: string; // human-readable note, e.g. "12 of 45 tools"
}
