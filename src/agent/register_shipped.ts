// Port of internal/agent/register_shipped.go.
//
// The shipped tier, translated to Go (adr/modular_nine.md §9.10): the tools Nine
// ships are plain in-process dispatcher handlers now — direct Go calls, no
// sandbox host — because the toolvm is being removed. Names, descriptions and
// schemas are carried over unchanged from the shipped catalog so the model sees
// exactly what it saw before. The two Live process programs (pursue, reflect)
// are NOT here; they stay on the toolvm host until its removal completes.

import type * as llm from "../llm/index.js";
import type { Dispatcher, HandlerFn } from "./dispatcher.js";
import { shippedFS } from "./shipped_fs.js";
import { shippedTime } from "./shipped_time.js";
import { shippedHTTPGet, shippedHTTPPost } from "./shipped_http.js";
import { shippedWebPageRead, shippedWebSearch } from "./shipped_web.js";

/** shippedToolDefs are the advertised definitions of the shipped tools. */
const shippedToolDefs: llm.ToolDef[] = [
  {
    name: "time",
    displayName: "Get Time",
    description: "Return the current date and time in UTC (ISO-8601 and a readable form).",
    input_schema: JSON.parse(`{"type":"object","properties":{}}`),
  },
  {
    name: "read_file",
    displayName: "Read File",
    description:
      "Read a file from the WORKSPACE FILESYSTEM. Paths resolve under /work; a relative path is taken as relative to it. Read part of a large file with lines (\"120-180\") or with offset and limit, rather than pulling the whole thing into context. Pass line_numbers when you intend to edit, so you can name the exact text for edit_file. A windowed read also returns a version token for write_file's if_unchanged. A spill/... path from a truncated tool result is read with this same tool.",
    input_schema: JSON.parse(
      `{"type":"object","required":["path"],"properties":{
\t\t\t"path":{"type":"string","description":"Path under the workspace, e.g. notes.txt or /work/notes.txt"},
\t\t\t"lines":{"type":"string","description":"1-based inclusive line range, e.g. \\"120-180\\" or \\"120\\". Preferred over offset/limit for text."},
\t\t\t"offset":{"type":"integer","description":"Byte offset to start at (default 0)."},
\t\t\t"limit":{"type":"integer","description":"Maximum bytes to return; omit or 0 for the rest of the file."},
\t\t\t"line_numbers":{"type":"boolean","description":"Prefix each line with its number."}
\t\t}}`,
    ),
  },
  {
    name: "write_file",
    displayName: "Write File",
    description:
      "Write content to a file on the WORKSPACE FILESYSTEM, creating parent directories as needed. To copy a large payload — a spilled tool result, typically — pass content_ref with its path instead of content, and the bytes never enter your context. Paths resolve under /work. Replaces the file whole: to change part of an existing file use edit_file, and to add to the end pass mode=append. A file written here is full-text searchable with file_search_text once the workspace scan sees it.",
    input_schema: JSON.parse(
      `{"type":"object","required":["path","content"],"properties":{
\t\t\t"path":{"type":"string"},
\t\t\t"content":{"type":"string"},
\t\t\t"mode":{"type":"string","enum":["replace","append"],"description":"replace (default) rewrites the file; append adds to the end without reading it."},
\t\t\t"if_unchanged":{"type":"string","description":"A version token from read_file. The write fails if the file changed since then."},
\t\t\t"preview":{"type":"boolean","description":"Return the diff this write would make and write nothing."},
\t\t\t"content_ref":{"type":"string","x-nine-ref":true,"description":"A path whose content to write here — a spill/... path from a truncated tool result, or another workspace file. Used instead of content; the data never passes through your context."}
\t\t}}`,
    ),
  },
  {
    name: "edit_file",
    displayName: "Edit File",
    description:
      "Replace exact text in a WORKSPACE FILESYSTEM file, leaving the rest byte-for-byte unchanged. Use this rather than write_file whenever the file already exists: it never loads the file into your context, so it works on a file far larger than your context window. old_text must match the file exactly, including indentation and line breaks — read the region with read_file(lines) first. The call fails, changing nothing, when the number of matches is not what you said to expect.",
    input_schema: JSON.parse(
      `{"type":"object","required":["path","old_text","new_text"],"properties":{
\t\t\t"path":{"type":"string"},
\t\t\t"old_text":{"type":"string","description":"Exact text to replace. Include enough surrounding lines to make it unique."},
\t\t\t"new_text":{"type":"string","description":"Replacement text. Empty deletes the matched text."},
\t\t\t"expect":{"description":"How many occurrences to replace: a positive integer (default 1), or \\"all\\"."},
\t\t\t"preview":{"type":"boolean","description":"Return the diff this edit would make and write nothing."}
\t\t}}`,
    ),
  },
  {
    name: "move_file",
    displayName: "Move File",
    description:
      "Move or rename a file inside the WORKSPACE FILESYSTEM. The file is relinked, not copied and not read, so this costs nothing for a large file and never spends context on its contents. Refuses an existing destination unless overwrite is true.",
    input_schema: JSON.parse(
      `{"type":"object","required":["from","to"],"properties":{
\t\t\t"from":{"type":"string"},
\t\t\t"to":{"type":"string"},
\t\t\t"overwrite":{"type":"boolean","description":"Replace the destination if it exists (default false)."}
\t\t}}`,
    ),
  },
  {
    name: "copy_file",
    displayName: "Copy File",
    description:
      "Copy a file inside the WORKSPACE FILESYSTEM. The contents stream from one path to the other without passing through your context, so a large file costs nothing to duplicate. Refuses an existing destination unless overwrite is true.",
    input_schema: JSON.parse(
      `{"type":"object","required":["from","to"],"properties":{
\t\t\t"from":{"type":"string"},
\t\t\t"to":{"type":"string"},
\t\t\t"overwrite":{"type":"boolean","description":"Replace the destination if it exists (default false)."}
\t\t}}`,
    ),
  },
  {
    name: "delete_file",
    displayName: "Delete File",
    description:
      "Delete one file, or one empty directory, from the WORKSPACE FILESYSTEM. The file is moved to Nine's trash rather than destroyed, so a mistake can be undone with trash_list and restore_file until the trash is swept. There is no recursive delete: delete a directory's contents first. Prefer this over `rm` in the shell, which destroys a file outright.",
    input_schema: JSON.parse(`{"type":"object","required":["path"],"properties":{"path":{"type":"string"}}}`),
  },
  {
    name: "trash_list",
    displayName: "List Trash",
    description:
      "List files recoverable from the trash, newest first: everything delete_file removed and every version write_file or edit_file replaced. Pass path to narrow to a path fragment. Each result names a trash entry to hand to restore_file.",
    input_schema: JSON.parse(
      `{"type":"object","properties":{
\t\t\t"path":{"type":"string","description":"Only entries whose original path contains this text."},
\t\t\t"limit":{"type":"integer","description":"Maximum entries to return (default 50)."}
\t\t}}`,
    ),
  },
  {
    name: "restore_file",
    displayName: "Restore File",
    description:
      "Restore a file from the trash to the workspace, by the entry name trash_list reports. Restores to its original path unless to names another. Never overwrites: if something already occupies the destination the call fails, since recovering one file by destroying another is not a recovery.",
    input_schema: JSON.parse(
      `{"type":"object","required":["entry"],"properties":{
\t\t\t"entry":{"type":"string","description":"Trash entry name from trash_list, e.g. 20260920T143015Z-1f2e3d4c."},
\t\t\t"path":{"type":"string","description":"Which file to restore, when the entry holds more than one."},
\t\t\t"to":{"type":"string","description":"Destination path; defaults to where the file came from."}
\t\t}}`,
    ),
  },
  {
    name: "diff_file",
    displayName: "Diff File",
    description:
      "Show what changed in a workspace file, as a unified diff against the version before the most recent change. Use it to report an edit back to the person you are working for, rather than describing the change in prose. Only a file that write_file, edit_file or delete_file has changed has a previous version; pass against with a trash entry name from trash_list to compare with an older one.",
    input_schema: JSON.parse(
      `{"type":"object","required":["path"],"properties":{
\t\t\t"path":{"type":"string"},
\t\t\t"against":{"type":"string","description":"Trash entry name to compare against; defaults to the most recent version of this file."}
\t\t}}`,
    ),
  },
  {
    name: "http_get",
    displayName: "HTTP GET",
    description: "Fetch a URL and return its status and body.",
    input_schema: JSON.parse(`{"type":"object","required":["url"],"properties":{"url":{"type":"string"},"headers":{"type":"object"}}}`),
  },
  {
    name: "http_post",
    displayName: "HTTP POST",
    description: "POST a body to a URL and return the status and response.",
    input_schema: JSON.parse(`{"type":"object","required":["url"],"properties":{"url":{"type":"string"},"body":{},"headers":{"type":"object"}}}`),
  },
  {
    name: "web_page_read",
    displayName: "Read Web Page",
    description: "Fetch a web page and return its readable text, with markup and scripts stripped.",
    input_schema: JSON.parse(`{"type":"object","required":["url"],"properties":{"url":{"type":"string"}}}`),
  },
  {
    name: "web_search",
    displayName: "Web Search",
    description:
      "Search the web and return result titles, URLs, and snippets. Uses DuckDuckGo by default; set SEARCH_PROVIDER=brave|serpapi and SEARCH_API_KEY for another backend.",
    input_schema: JSON.parse(
      `{"type":"object","required":["query"],"properties":{"query":{"type":"string"},"limit":{"type":"integer"}}}`,
    ),
  },
];

/** ShippedDefs returns the shipped tools' definitions (adr/modular_nine.md §9.10). */
export function ShippedDefs(): llm.ToolDef[] {
  return [...shippedToolDefs];
}

/** ShippedToolNames returns the shipped tools' names, in catalog order. */
export function ShippedToolNames(): string[] {
  return shippedToolDefs.map((d) => d.name);
}

/**
 * RegisterShippedTools registers the shipped tools on d as builtin handlers,
 * confined to the workspace at root. Empty root registers handlers that explain
 * the missing setting instead of failing as unknown tools.
 */
export function registerShippedTools(d: Dispatcher, root: string): void {
  const fsx = new shippedFS(root);
  const handlers: Record<string, HandlerFn> = {
    time: () => shippedTime(),
    read_file: (signal, args) => fsx.readFile(signal, args),
    write_file: (signal, args) => fsx.writeFile(signal, args),
    edit_file: (signal, args) => fsx.editFile(signal, args),
    move_file: (signal, args) => fsx.moveFile(signal, args),
    copy_file: (signal, args) => fsx.copyFile(signal, args),
    delete_file: (signal, args) => fsx.deleteFile(signal, args),
    trash_list: (signal, args) => fsx.trashList(signal, args),
    restore_file: (signal, args) => fsx.restoreFile(signal, args),
    diff_file: (signal, args) => fsx.diffFile(signal, args),
    http_get: shippedHTTPGet,
    http_post: shippedHTTPPost,
    web_page_read: shippedWebPageRead,
    web_search: shippedWebSearch,
  };
  for (const def of shippedToolDefs) {
    const fn = handlers[def.name]!;
    d.handlers[def.name] = fn;
    d.backends[def.name] = "builtin";
    if (def.input_schema !== undefined) {
      d.declareRefParams(def.name, def.input_schema);
    }
  }
}
