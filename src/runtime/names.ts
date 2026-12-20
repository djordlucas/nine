import { log } from "./log.js";

// nameFromPrompt derives a short slug from the first ~5 words of a prompt.
// Returns an empty string if text is blank.
export function nameFromPrompt(text: string): string {
  log.debug("nameFromPrompt", "text", text);
  let words = text.split(/\s+/).filter((w) => w !== "");
  const maxWords = 5;
  if (words.length > maxWords) {
    words = words.slice(0, maxWords);
  }
  const parts: string[] = [];
  for (const w of words) {
    let b = "";
    for (const c of w.toLowerCase()) {
      if ((c >= "a" && c <= "z") || (c >= "0" && c <= "9")) {
        b += c;
      }
    }
    if (b !== "") {
      parts.push(b);
    }
  }
  let name = parts.join("-");
  const maxLen = 32;
  if (name.length > maxLen) {
    name = name.slice(0, maxLen);
  }
  log.debug("nameFromPrompt result", "name", name);
  return name;
}
