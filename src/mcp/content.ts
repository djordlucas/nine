import { writeFile } from "node:fs/promises";
import { join } from "node:path";

// Content is one item of a tools/call result. MCP defines several kinds and a
// server may return a mix — Playwright's browser_take_screenshot answers with
// a text summary *and* an image in the same response.
export interface Content {
  type: string;
  text?: string;
  data?: string; // image/audio: base64
  mimeType?: string; // image/audio
  uri?: string; // resource_link
  name?: string; // resource_link
  resource?: ContentResource | null;
}

/** The embedded resource of a "resource" content part. */
export interface ContentResource {
  uri?: string;
  mimeType?: string;
  text?: string;
  blob?: string; // base64
}

// flattenContent renders a tools/call result as the single string Nine's tool
// contract returns. The optional spillDir is where binary parts are written
// (the owning connection's cache dir); empty falls back to
// NINE_PLUGIN_CACHE_DIR.
//
// Everything that is not text used to be dropped on the floor. That is worse
// than it sounds: a screenshot came back as a text summary saying a screenshot
// was taken, plus the image — so the model was handed a confident description
// of a picture it never received, and had no way to tell. Nothing is silently
// discarded now. Binary parts are written to the spill dir and named
// in the text, so the bytes stay reachable (read_file) without spending a
// context window on base64.
export async function flattenContent(tool: string, content: Content[], spillDir?: string): Promise<string> {
  const dir0 = spillDir ?? "";
  let b = "";
  for (const c of content) {
    switch (c.type) {
      case "text":
        b += c.text ?? "";
        break;

      case "image":
      case "audio":
        b += await writeBinaryPart(tool, c.type, c.mimeType ?? "", c.data ?? "", dir0);
        break;

      case "resource":
        if (c.resource === null || c.resource === undefined) {
          b += `\n[${c.type}: empty resource]`;
        } else if (c.resource.text) {
          b += c.resource.text;
        } else if (c.resource.blob) {
          b += await writeBinaryPart(tool, "resource", c.resource.mimeType ?? "", c.resource.blob, dir0);
        } else {
          b += `\n[resource: ${c.resource.uri ?? ""}]`;
        }
        break;

      case "resource_link":
        b += `\n[resource: ${c.name ?? ""} ${c.uri ?? ""}]`;
        break;

      default:
        // An unknown kind is still reported rather than dropped: a future MCP
        // content type should look like something missing, not like nothing.
        b += `\n[unsupported MCP content type ${JSON.stringify(c.type)}]`;
        break;
    }
  }
  return b;
}

// writeBinaryPart saves a base64 part in dir and notes where it went. With no
// dir configured it says what was received and that it was not kept — still
// better than silence.
async function writeBinaryPart(tool: string, kind: string, mime: string, data: string, dir: string): Promise<string> {
  if (data === "") {
    return `\n[${kind}: empty]`;
  }
  const decoded = decodeBase64Strict(data);
  if (decoded === null) {
    return `\n[${kind}: undecodable base64 (${data.length} chars)]`;
  }

  if (dir === "") {
    dir = process.env.NINE_PLUGIN_CACHE_DIR ?? "";
  }
  if (dir === "") {
    return `\n[${kind}: ${mime}, ${decoded.length} bytes, not saved — no plugin cache dir configured]`;
  }
  // The tool name is server-supplied and lands in a path, so it is sanitized
  // rather than trusted: a server advertising a tool called "../escaped" would
  // otherwise write its image outside the cache dir, anywhere the daemon can
  // write. Verified before fixing — the file really did land in the parent.
  const name = `${safeFileName(tool)}-${process.hrtime.bigint()}${extensionForMIME(mime)}`;
  const path = join(dir, name);
  try {
    await writeFile(path, decoded, { mode: 0o600 });
  } catch (err) {
    return `\n[${kind}: ${mime}, ${decoded.length} bytes, could not be saved: ${(err as Error).message}]`;
  }
  return `\n[${kind}: ${mime}, ${decoded.length} bytes, saved to ${path}]`;
}

// decodeBase64Strict is encoding/base64 StdEncoding.DecodeString: unlike
// Buffer.from(s, "base64") it rejects bad padding and non-alphabet bytes.
function decodeBase64Strict(s: string): Buffer | null {
  if (s.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return null;
  return Buffer.from(s, "base64");
}

// safeFileName reduces a server-supplied name to something that cannot steer a
// path: separators, traversal, and anything outside a conservative set are
// replaced. Empty or fully-stripped input still yields a usable stem.
export function safeFileName(s: string): string {
  let b = "";
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (
      (c >= 0x61 && c <= 0x7a) || // a-z
      (c >= 0x41 && c <= 0x5a) || // A-Z
      (c >= 0x30 && c <= 0x39) || // 0-9
      ch === "-" ||
      ch === "_"
    ) {
      b += ch;
    } else {
      b += "_";
    }
  }
  const out = b.replace(/^_+|_+$/g, "");
  if (out === "") {
    return "part";
  }
  return out;
}

/** extensionForMIME picks a file extension so a saved part is recognisable. */
export function extensionForMIME(mime: string): string {
  // Strip any parameters ("image/png; charset=..."), then take the subtype.
  const head = mime.split(";")[0] ?? "";
  const trimmed = head.trim();
  const slash = trimmed.indexOf("/");
  if (slash < 0) return ".bin";
  let sub = trimmed.slice(slash + 1);
  if (sub === "") return ".bin";
  const plus = sub.lastIndexOf("+");
  if (plus >= 0) sub = sub.slice(plus + 1); // image/svg+xml → xml
  for (const ch of sub) {
    const c = ch.codePointAt(0)!;
    if (!((c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39))) {
      return ".bin";
    }
  }
  return "." + sub;
}
