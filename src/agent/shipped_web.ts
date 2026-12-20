// Port of internal/agent/shipped_web.go.
//
// web_page_read and web_search, ported from the sandbox's nine:html.

import process from "node:process";

import { fetchURL, shippedHTTPClient } from "./shipped_http.js";
import { decodeArgs } from "./workspace.js";

/** shippedWebPageRead implements web_page_read: fetch a page, return readable text with markup, scripts and styles stripped. */
export async function shippedWebPageRead(signal: AbortSignal | undefined, args: unknown): Promise<string> {
  const req = decodeArgs<{ url: string }>(args);
  if (req === null) {
    throw new Error("web_page_read: json: cannot unmarshal value into Go value of type struct");
  }
  const client = new shippedHTTPClient(["*"], ["GET"], 60_000);
  try {
    const headers = { "User-Agent": "Mozilla/5.0 (compatible; nine-agent/1.0)" };
    const [status, body] = await fetchURL(signal, client, ["*"], ["GET"], "GET", req.url ?? "", headers, null);
    return JSON.stringify({ status, text: htmlToText(body) });
  } finally {
    client.close();
  }
}

/**
 * htmlToText is the port of nine:html's textOf: a tokenizer that drops script
 * and style contents wholesale (a "<" inside them is not markup) and unescapes
 * entities in the remaining text.
 */
export function htmlToText(html: string): string {
  let b = "";
  let i = 0;
  const n = html.length;
  let skip = ""; // inside <script> or <style>
  while (i < n) {
    const c = html[i]!;
    if (c === "<") {
      // comment
      if (html.startsWith("<!--", i)) {
        const end = html.indexOf("-->", i + 4);
        if (end < 0) {
          break;
        }
        i = i + 4 + end + 3; // Go: i += 4 + end + 3 (end is relative to i+4)
        continue;
      }
      const end = html.indexOf(">", i);
      if (end < 0) {
        break;
      }
      const tag = html.slice(i + 1, end);
      const name = tagName(tag);
      if (skip !== "") {
        if (isCloseTag(tag) && name === skip) {
          skip = "";
        }
        i = end + 1; // Go: i += end + 1 (end is relative to i)
        continue;
      }
      if (name === "script" || name === "style") {
        if (!tag.trimEnd().endsWith("/")) {
          skip = name;
        }
        i = end + 1;
        continue;
      }
      i = end + 1;
      if (["br", "p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6"].includes(name)) {
        b += "\n";
      }
      continue;
    }
    if (c === "&") {
      const ent = decodeEntity(html.slice(i));
      if (ent !== "") {
        b += ent;
        i += entityLen(html.slice(i));
        continue;
      }
    }
    b += c;
    i++;
  }
  // collapse whitespace runs and blank lines
  const lines = b.split("\n");
  const out: string[] = [];
  for (let l of lines) {
    l = l.split(/\s+/).filter((w) => w !== "").join(" ");
    if (l !== "") {
      out.push(l);
    }
  }
  return out.join("\n");
}

/** tagName extracts the lowercased tag name from tag content. */
function tagName(tag: string): string {
  let t = tag.trim();
  t = t.startsWith("/") ? t.slice(1) : t;
  const i = t.search(/[ \t\n\r/>]/);
  if (i >= 0) {
    t = t.slice(0, i);
  }
  return t.toLowerCase();
}

function isCloseTag(tag: string): boolean {
  return tag.trimStart().startsWith("/");
}

/** decodeEntity decodes one HTML entity at the start of s, or "". */
function decodeEntity(s: string): string {
  if (!s.startsWith("&")) {
    return "";
  }
  if (s.startsWith("&#x") || s.startsWith("&#X")) {
    const end = s.indexOf(";");
    if (end < 0) {
      return "";
    }
    const v = parseInt(s.slice(3, end), 16);
    if (!Number.isNaN(v) && v > 0 && v < 0x110000) {
      return String.fromCodePoint(v);
    }
    return "";
  }
  if (s.startsWith("&#")) {
    const end = s.indexOf(";");
    if (end < 0) {
      return "";
    }
    const v = parseInt(s.slice(2, end), 10);
    if (!Number.isNaN(v) && v > 0 && v < 0x110000) {
      return String.fromCodePoint(v);
    }
    return "";
  }
  const named: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&apos;": "'",
    "&nbsp;": " ",
    "&mdash;": "—",
    "&ndash;": "–",
    "&hellip;": "…",
  };
  for (const [k, v] of Object.entries(named)) {
    if (s.startsWith(k)) {
      return v;
    }
  }
  return "";
}

/** entityLen is how many bytes the entity at s occupies. */
function entityLen(s: string): number {
  if (s.startsWith("&")) {
    const i = s.indexOf(";");
    if (i > 0) {
      return i + 1;
    }
  }
  return 1;
}

/**
 * findByClass is the port of nine:html's findByClass: elements carrying the
 * given class, as {text, attrs}. Used by web_search to scrape DuckDuckGo's HTML
 * results (result__a titles, result__snippet snippets).
 */
function findByClass(html: string, className: string): htmlElement[] {
  const out: htmlElement[] = [];
  let i = 0;
  while (i < html.length) {
    if (html[i] !== "<" || html.startsWith("<!--", i)) {
      i++;
      continue;
    }
    const end = html.indexOf(">", i);
    if (end < 0) {
      break;
    }
    const tag = html.slice(i + 1, end);
    const name = tagName(tag);
    if (name === "script" || name === "style") {
      // skip contents
      const close = html.toLowerCase().indexOf("</" + name, i + end + 1);
      if (close < 0) {
        break;
      }
      const gt = html.indexOf(">", i + end + 1 + close);
      if (gt < 0) {
        break;
      }
      i = i + end + 1 + close + gt + 1;
      continue;
    }
    const attrs = parseAttrs(tag);
    if (hasClass(attrs["class"] ?? "", className)) {
      // find the close tag for this element (naive: first </name>)
      const close = html.toLowerCase().indexOf("</" + name + ">", i + end + 1);
      let inner = "";
      if (close >= 0) {
        inner = html.slice(i + end + 1, i + end + 1 + close);
      }
      out.push({ text: htmlToText(inner), attrs });
      if (close < 0) {
        break;
      }
      i = i + end + 1 + close + name.length + 3;
      continue;
    }
    i = end + 1;
  }
  return out;
}

interface htmlElement {
  text: string;
  attrs: Record<string, string>;
}

/** parseAttrs parses the attribute portion of a tag. */
function parseAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  let t = tag.trim();
  const sp = t.search(/[ \t\n\r]/);
  if (sp >= 0) {
    t = t.slice(sp + 1);
  }
  while (t.length > 0) {
    t = t.replace(/^[ \t\n\r/]+/, "");
    if (t === "") {
      break;
    }
    const eq = t.indexOf("=");
    if (eq < 0) {
      break;
    }
    const key = t.slice(0, eq).trim().toLowerCase();
    const rest = t.slice(eq + 1).trim();
    let val: string;
    if (rest.length > 0 && (rest[0] === '"' || rest[0] === "'")) {
      const q = rest[0];
      const end = rest.indexOf(q, 1);
      if (end >= 0) {
        val = rest.slice(1, 1 + end);
        t = rest.slice(1 + end + 1);
      } else {
        break;
      }
    } else {
      const sp2 = rest.search(/[ \t\n\r]/);
      if (sp2 >= 0) {
        val = rest.slice(0, sp2);
        t = rest.slice(sp2);
      } else {
        val = rest;
        t = "";
      }
    }
    out[key] = val;
  }
  return out;
}

function hasClass(classAttr: string, want: string): boolean {
  return classAttr.split(/\s+/).includes(want);
}

/**
 * searchAllowHosts is web_search's real allowlist: three known search endpoints.
 * The tool that can be constrained is constrained.
 */
export const searchAllowHosts = ["html.duckduckgo.com", "api.search.brave.com", "serpapi.com"];

/**
 * shippedWebSearch implements web_search: DuckDuckGo HTML by default, Brave or
 * SerpAPI when SEARCH_PROVIDER/SEARCH_API_KEY are set in the daemon's env.
 */
export async function shippedWebSearch(signal: AbortSignal | undefined, args: unknown): Promise<string> {
  const req = decodeArgs<{ query: string; limit?: number }>(args);
  if (req === null) {
    throw new Error("web_search: json: cannot unmarshal value into Go value of type struct");
  }
  let n = req.limit ?? 0;
  if (n <= 0 || n > 25) {
    n = 10;
  }
  const provider = process.env["SEARCH_PROVIDER"] ?? "";
  const apiKey = process.env["SEARCH_API_KEY"] ?? "";

  const client = new shippedHTTPClient(searchAllowHosts, ["GET"], 60_000);
  try {
    let results: Record<string, string>[];
    switch (provider) {
      case "brave":
        results = await searchBrave(signal, client, req.query ?? "", n, apiKey);
        break;
      case "serpapi":
        results = await searchSerpAPI(signal, client, req.query ?? "", n, apiKey);
        break;
      default:
        results = await searchDDG(signal, client, req.query ?? "", n);
    }
    return JSON.stringify(results);
  } finally {
    client.close();
  }
}

async function searchDDG(
  signal: AbortSignal | undefined,
  client: shippedHTTPClient,
  query: string,
  limit: number,
): Promise<Record<string, string>[]> {
  const u = "https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query);
  const headers = {
    "User-Agent": "Mozilla/5.0 (compatible; nine-agent/1.0)",
    "Accept-Language": "en-US,en;q=0.9",
  };
  let body: string;
  try {
    [, body] = await fetchURL(signal, client, searchAllowHosts, ["GET"], "GET", u, headers, null);
  } catch (err) {
    return [{ error: err instanceof Error ? err.message : String(err) }];
  }
  const titles = findByClass(body, "result__a");
  const snippets = findByClass(body, "result__snippet");
  const out: Record<string, string>[] = [];
  for (let i = 0; i < titles.length && i < snippets.length && out.length < limit; i++) {
    out.push({
      title: titles[i]!.text,
      url: decodeDDGURL(titles[i]!.attrs["href"] ?? ""),
      snippet: snippets[i]!.text,
    });
  }
  return out;
}

/** decodeDDGURL unwraps DuckDuckGo's redirector (the real URL is the uddg param). */
function decodeDDGURL(href: string): string {
  if (!href.includes("uddg=")) {
    return href;
  }
  let abs = href;
  if (abs.startsWith("//")) {
    abs = "https:" + abs;
  }
  let u: URL;
  try {
    u = new URL(abs);
  } catch {
    return href;
  }
  if (u.host === "") {
    try {
      u = new URL(href, "https://duckduckgo.com");
    } catch {
      return href;
    }
  }
  const v = u.searchParams.get("uddg");
  if (v !== null && v !== "") {
    return v;
  }
  return href;
}

async function searchBrave(
  signal: AbortSignal | undefined,
  client: shippedHTTPClient,
  query: string,
  limit: number,
  apiKey: string,
): Promise<Record<string, string>[]> {
  const u = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`;
  const headers = { Accept: "application/json", "X-Subscription-Token": apiKey };
  let body: string;
  try {
    [, body] = await fetchURL(signal, client, searchAllowHosts, ["GET"], "GET", u, headers, null);
  } catch (err) {
    return [{ error: err instanceof Error ? err.message : String(err) }];
  }
  let parsed: { web?: { results?: { title: string; url: string; description: string }[] } };
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch (err) {
    return [{ error: err instanceof Error ? err.message : String(err) }];
  }
  const out: Record<string, string>[] = [];
  for (const r of parsed.web?.results ?? []) {
    if (out.length >= limit) {
      break;
    }
    out.push({ title: r.title, url: r.url, snippet: r.description });
  }
  return out;
}

async function searchSerpAPI(
  signal: AbortSignal | undefined,
  client: shippedHTTPClient,
  query: string,
  limit: number,
  apiKey: string,
): Promise<Record<string, string>[]> {
  const u = `https://serpapi.com/search?q=${encodeURIComponent(query)}&num=${limit}&api_key=${encodeURIComponent(apiKey)}`;
  let body: string;
  try {
    [, body] = await fetchURL(signal, client, searchAllowHosts, ["GET"], "GET", u, null, null);
  } catch (err) {
    return [{ error: err instanceof Error ? err.message : String(err) }];
  }
  let parsed: { organic_results?: { title: string; link: string; snippet: string }[] };
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch (err) {
    return [{ error: err instanceof Error ? err.message : String(err) }];
  }
  const out: Record<string, string>[] = [];
  for (const r of parsed.organic_results ?? []) {
    if (out.length >= limit) {
      break;
    }
    out.push({ title: r.title, url: r.link, snippet: r.snippet });
  }
  return out;
}
