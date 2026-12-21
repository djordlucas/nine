import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extensionForMIME, flattenContent, safeFileName, type Content } from "./content.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "nine-mcp-content-"));
  dirs.push(d);
  return d;
}

// pngContent is a one-pixel PNG as an MCP image part.
function pngContent(): Content {
  const raw = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
  return { type: "image", mimeType: "image/png", data: raw.toString("base64") };
}

describe("flattenContent", () => {
  it("keeps the screenshot shape: text summary plus the saved image", async () => {
    const dir = tempDir();
    const summary = "### Result\n- [Screenshot of viewport](.playwright-mcp/page.png)\n";
    const got = await flattenContent("browser_take_screenshot", [
      { type: "text", text: summary },
      pngContent(),
    ], dir);

    expect(got).toContain(summary);
    expect(got).toContain("image/png");

    // The bytes have to actually be somewhere, not just described.
    const entries = readdirSync(dir);
    expect(entries).toHaveLength(1);
    const saved = path.join(dir, entries[0]!);
    expect(got).toContain(saved);
    expect(readFileSync(saved).length).toBe(11);
    expect(path.extname(saved)).toBe(".png");
  });

  it("never inlines the base64 payload into the text", async () => {
    const dir = tempDir();
    const img = pngContent();
    const got = await flattenContent("shot", [img], dir);
    expect(got).not.toContain(img.data!);
  });

  it("reports an image that could not be saved", async () => {
    const got = await flattenContent("shot", [pngContent()], "");
    for (const want of ["image", "image/png", "not saved"]) {
      expect(got).toContain(want);
    }
  });

  it("reads a text resource and files a blob resource", async () => {
    const dir = tempDir();
    const textRes: Content = {
      type: "resource",
      resource: { uri: "file:///a.txt", mimeType: "text/plain", text: "embedded text" },
    };
    const blobRes: Content = {
      type: "resource",
      resource: {
        uri: "file:///a.bin",
        mimeType: "application/octet-stream",
        blob: Buffer.from("bytes").toString("base64"),
      },
    };

    const got = await flattenContent("t", [textRes, blobRes], dir);
    expect(got).toContain("embedded text");
    expect(got).toContain("application/octet-stream");
  });

  it("reports an unknown content type rather than dropping it", async () => {
    const got = await flattenContent("t", [{ type: "hologram" }], tempDir());
    expect(got).toContain("hologram");
  });

  it("mentions a resource_link's name and URI", async () => {
    const got = await flattenContent("t", [{ type: "resource_link", name: "report", uri: "file:///r.pdf" }], tempDir());
    expect(got).toContain("report");
    expect(got).toContain("file:///r.pdf");
  });

  it("cannot be made to escape the cache dir by a tool name", async () => {
    const parent = tempDir();
    const cache = path.join(parent, "cache");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(cache, { recursive: true });

    for (const hostile of ["../escaped", "../../etc/passwd", "a/b", "..\\win", "/abs"]) {
      await flattenContent(hostile, [pngContent()], cache);
    }

    // Nothing may appear beside the cache dir.
    for (const e of readdirSync(parent)) {
      expect(e).toBe("cache");
    }
    // The parts still landed somewhere: the guard sanitizes rather than drops.
    expect(readdirSync(cache)).toHaveLength(5);
  });
});

describe("extensionForMIME", () => {
  it.each([
    ["image/png", ".png"],
    ["image/jpeg", ".jpeg"],
    ["image/svg+xml", ".xml"],
    ["image/png; charset=utf8", ".png"],
    ["application/octet-stream", ".bin"], // hyphen is not [a-z0-9]
    ["", ".bin"],
    ["nonsense", ".bin"],
    ["image/../../etc/passwd", ".bin"], // never let a mime type shape a path
  ])("%s → %s", (mime, want) => {
    expect(extensionForMIME(mime)).toBe(want);
  });
});

describe("safeFileName", () => {
  it.each([
    ["browser_take_screenshot", "browser_take_screenshot"],
    ["../escaped", "escaped"],
    ["a/b", "a_b"],
    ["/abs", "abs"],
    ["", "part"],
    ["...", "part"],
  ])("%s → %s", (in_, want) => {
    expect(safeFileName(in_)).toBe(want);
  });
});
