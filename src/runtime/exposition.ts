import * as ninectx from "../context/index.js";

// defaultResidentTools are the tools a deferred loop always advertises with
// their schemas (adr/deferred-tool-schemas.md §3.1, "Phase 1 as built"): the
// ten built-in tools called in more than 5% of the eval corpus's runs, plus
// the structural ones — tool_search is the load path, skill_read follows the
// self-model's skill list, ask_human and run_agent are the interactive and
// delegating roles' own. A tool the loop does not have is simply absent;
// [context] resident_tools adds to the list.
export const defaultResidentTools = [
  "process_list", "read_file", "write_file", "memory_get", "memory_set",
  "list_files", "file_search_text", "goal_list", "process_start", "delete_file",
  "tool_search", "skill_read", "ask_human", "run_agent",
];

// toolkits groups Nine's own tools for the deferred index and for a toolkit
// load through tool_search. Their names describe themselves, so the index
// lists them by name alone.
export const toolkits: Record<string, string[]> = {
  workspace: ["read_file", "write_file", "edit_file", "list_files", "file_search_text",
    "diff_file", "move_file", "copy_file", "delete_file", "trash_list", "restore_file"],
  memory: ["memory_get", "memory_set", "memory_list", "memory_delete"],
  skills: ["skill_list", "skill_read", "skill_search", "skill_write", "skill_modify"],
  delegation: ["run_agent", "run_agents", "workflow_create", "workflow_get", "workflow_update", "workflow_list", "workflow_run_step", "workflow_retry_step"],
  goals: ["goal_create", "goal_get", "goal_list", "goal_update_status"],
  processes: ["process_list", "process_show", "process_start", "process_stop", "process_send"],
  jobs: ["job_check", "job_wait", "job_cancel", "job_list"],
  web: ["http_get", "http_post", "web_page_read", "web_search"],
  messages: ["ask_human", "notify_user", "queued_messages_get", "queued_message_mark_consumed",
    "queued_messages_mark_all_consumed", "queued_messages_count", "queued_messages_unconsumed_count"],
  catalog: ["tool_list", "tool_search", "doc_read", "doc_search", "capability_request"],
  data: ["sql_query"],
  time: ["time"],
};

// toolkitOf maps a built-in tool name to its toolkit.
export const toolkitOf: Record<string, string> = (() => {
  const m: Record<string, string> = {};
  for (const [kit, names] of Object.entries(toolkits)) {
    for (const n of names) {
      m[n] = kit;
    }
  }
  return m;
})();

// builtinGlosses annotate the built-in tools whose names mislead on their own.
export const builtinGlosses: Record<string, string> = {
  delete_file: "to trash",
};

// annotateBuiltin sets the toolkit and gloss of a tool Nine names.
export function annotateBuiltin(tw: ninectx.ToolWithVector): void {
  tw.toolkit = toolkitOf[tw.tool.name];
  tw.gloss = builtinGlosses[tw.tool.name];
}

// annotateExternal sets the toolkit of a tool Nine did not name — a plugin's,
// an MCP server's, an operator's or a generated one — and glosses it with the
// first clause of its description, since its name may say nothing.
export function annotateExternal(tw: ninectx.ToolWithVector, kit: string): void {
  tw.toolkit = kit;
  tw.gloss = firstClause(tw.tool.description, 10);
}

// pluginToolkit is the toolkit of a plugin's tools: "mcp/<server>" for an MCP
// server, the plugin's name otherwise.
export function pluginToolkit(pluginName: string): string {
  const prefix = "mcp:";
  if (pluginName.startsWith(prefix)) {
    return "mcp/" + pluginName.slice(prefix.length);
  }
  return pluginName;
}

// firstClause returns s up to its first sentence or clause break, cut to at
// most maxWords words, so it reads as a gloss.
export function firstClause(s: string, maxWords: number): string {
  const i = s.search(/[.;:\n—(]/);
  if (i >= 0) {
    s = s.slice(0, i);
  }
  let words = s.split(/\s+/).filter((w) => w !== "");
  if (words.length > maxWords) {
    words = words.slice(0, maxWords);
  }
  return words.join(" ").replace(/,$/, "");
}
