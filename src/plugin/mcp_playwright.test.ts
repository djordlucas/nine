import http from "node:http";
import type { AddressInfo } from "node:net";
import { readdirSync, statSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newManager, type Manager, type Plugin } from "./manager.js";
import type { ServerSpec } from "../mcp/mcp.js";

// Browser automation, end to end, against the real upstream server.
//
// Nine used to ship its own Playwright wrapper as a Node plugin. It is gone: a
// browser is now an ordinary [[mcp.server]] (docs/browser.md), which means the
// thing worth testing is no longer "do our browser tools work" but "does a
// real, third-party MCP server load and answer when the manager connects to it
// directly". The rest of the MCP tests run against the compiled testmcpserver
// fixture, which is fast and hermetic but agrees with us by construction — it
// cannot catch a handshake quirk, a slow `npx` cold start, or a content shape
// we guessed wrong. This one can, which is exactly why it exists and why it is
// opt-in.
//
//   NINE_PLAYWRIGHT_TEST=1 npx vitest run src/plugin/mcp_playwright.test.ts
//
// Prerequisites: `npx` on PATH, and a browser for Playwright to drive:
//
//   npx @playwright/mcp@0.0.79 install-browser chrome-for-testing
//
// Note that this is *not* `npx playwright install chromium`. Under
// `--browser chromium` this server resolves a "chrome-for-testing" build it
// manages itself, and fails with a bare "not installed" error if only the
// playwright-managed chromium is present.

// playwrightPackage pins the version this test was validated against. An
// unpinned `@playwright/mcp` would make a green test go red on an upstream
// release with no commit here, which is a bad trade for a test whose whole
// job is to tell us when *our* side broke. Bump it deliberately.
const playwrightPackage = "@playwright/mcp@0.0.79";

// Cold `npx` resolution dominates: the handshake default allows 3 minutes
// for exactly this reason. Kept explicit so a slow fetch reads as a slow
// fetch rather than a mysterious failure.
const playwrightHandshake = "5m";

// requirePlaywright gates the test. Missing prerequisites *after* opting in
// are a failure, not a skip: an operator who set the variable asked for this
// to run, and silently skipping is how a browser test rots unnoticed.
const playwrightIt = process.env.NINE_PLAYWRIGHT_TEST === "1" ? it : it.skip;

const servers: http.Server[] = [];
const started: Array<[Plugin, Manager]> = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const [p, m] of started.splice(0)) {
    await m.stop(p).catch(() => {});
  }
  for (const s of servers.splice(0)) {
    await new Promise<void>((r) => s.close(() => r()));
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Started {
  p: Plugin;
  m: Manager;
  cacheRoot: string;
}

// startPlaywrightServer connects the manager to the upstream Playwright
// server, wired exactly as the daemon wires an [[mcp.server]] — same manager,
// same instance naming, same spec. Nothing here reaches into any bridge
// (there is none any more).
async function startPlaywrightServer(): Promise<Started> {
  process.env.NINE_MCP_HANDSHAKE_TIMEOUT = playwrightHandshake;

  const cacheRoot = mkdtempSync(path.join(os.tmpdir(), "nine-pw-cache-"));
  const outputDir = mkdtempSync(path.join(os.tmpdir(), "nine-pw-out-"));
  dirs.push(cacheRoot, outputDir);

  const spec: ServerSpec = {
    name: "playwright",
    command: "npx",
    args: [
      "-y",
      playwrightPackage,
      "--headless",
      // Upstream defaults to the `chrome` channel — a real Google Chrome
      // install — and fails outright without one. `chromium` selects the
      // portable build the server manages itself (see the install note at
      // the top of this file).
      "--browser",
      "chromium",
      // Keep the profile in memory so a test run leaves no browser state
      // behind and cannot inherit any.
      "--isolated",
      // The container this may run in is already the isolation boundary,
      // and Chromium's own sandbox needs namespace privileges that are
      // routinely unavailable there.
      "--no-sandbox",
      "--output-dir",
      outputDir,
    ],
  };

  const m = newManager("");
  // A cache dir is what makes binary content reachable: spilled image parts
  // are written there and named in the text reply, rather than spending a
  // context window on base64. Persisted so the assertions can read the file
  // back before stop reclaims the directory.
  await m.setCacheConfig(cacheRoot, () => true);

  const p = await m.startMCPServer(spec);
  started.push([p, m]);
  return { p, m, cacheRoot };
}

// servePage starts a local page for the browser to visit. Hermetic on
// purpose: the test asserts on the bridge, not on some third party's uptime
// or markup.
async function servePage(body: string): Promise<string> {
  const srv = http.createServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(body);
  });
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const addr = srv.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}/`;
}

// callTool invokes one tool with a deadline. Driving a real browser is slow
// enough that an unbounded call would hang a broken run instead of failing it.
async function callTool(m: Manager, p: Plugin, tool: string, args: unknown): Promise<string> {
  const res = await m.call(AbortSignal.timeout(120_000), p, tool, args);
  return res.output;
}

// findFiles lists every non-empty regular file under root.
function findFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (statSync(p).size > 0) out.push(p);
    }
  };
  walk(root);
  return out;
}

describe("playwright MCP (opt-in)", () => {
  // The server's tools arrive from the manager, prefixed with the name the
  // operator gave it in nine.toml. This is the load-bearing claim of the whole
  // move: a browser reaches Nine through the ordinary plugin path, with no
  // browser-specific code anywhere in the daemon.
  playwrightIt("advertises prefixed tools", async () => {
    const { p } = await startPlaywrightServer();

    expect(p.name).toBe("mcp:playwright");

    const got = new Set(p.tools.map((t) => t.name));
    // A deliberately small set: the ones the docs promise and the ones the
    // other tests here call. Asserting the full roster would turn every
    // upstream addition into a failure.
    for (const want of [
      "playwright__browser_navigate",
      "playwright__browser_snapshot",
      "playwright__browser_take_screenshot",
    ]) {
      expect(got.has(want), `${want} missing; got ${[...got].sort()}`).toBe(true);
    }
    // Unprefixed names must not leak through, or two servers exposing the
    // same tool would collide and one would be silently dropped (R-PLUG.9).
    expect(got.has("browser_navigate")).toBe(false);
  });

  // A page is fetched and read back through the manager — the replacement
  // for the old browser_navigate + browser_extract pair, and the proof that a
  // round trip carrying real page data survives the stdio transport.
  //
  // What navigate returns is worth knowing before writing an agent against
  // it: at this version the reply carries the URL and title inline, but the
  // accessibility snapshot is written into --output-dir and merely *linked*,
  // so the page text is not in the reply. Content that must land in the
  // model's context has to be asked for explicitly, which is what
  // browser_evaluate does below.
  playwrightIt("navigates and reads the page", async () => {
    const { p, m } = await startPlaywrightServer();

    const marker = "nine-mcp-browser-marker";
    const title = "Nine MCP";
    const url = await servePage(
      `<!doctype html><title>${title}</title><h1>${marker}</h1>`,
    );

    const out = await callTool(m, p, "playwright__browser_navigate", { url });
    expect(out).toContain(title);
    expect(out).toContain(url);

    // Page text, inline. This is the call that actually puts content in
    // front of the model, and the one an agent reaches for where it used to
    // use browser_extract.
    const got = await callTool(m, p, "playwright__browser_evaluate", {
      function: "() => document.body.innerText",
    });
    expect(got).toContain(marker);
  });

  // The content path that had no real-server coverage: a screenshot comes
  // back as a text summary *and* an image part. The image must reach the
  // cache dir and be named in the reply — dropping it handed the model a
  // confident description of a picture it never received.
  playwrightIt("saves a screenshot to the cache dir", async () => {
    const { p, m, cacheRoot } = await startPlaywrightServer();

    const url = await servePage(`<!doctype html><title>Shot</title><h1>shot</h1>`);
    await callTool(m, p, "playwright__browser_navigate", { url });

    const out = await callTool(m, p, "playwright__browser_take_screenshot", {});

    expect(out).not.toContain("not saved");
    // Base64 must not be inlined into the reply — that is the regression the
    // cache-dir handoff exists to prevent.
    expect(out).not.toContain("iVBORw0KGgo");

    const saved = findFiles(cacheRoot);
    expect(saved.length, `no file written under the server cache dir; reply was:\n${out}`).toBeGreaterThan(0);
    // The reply has to name the file, or the bytes are unreachable in
    // practice.
    const named = saved.some((f) => out.includes(path.basename(f)));
    expect(named, `reply does not name any saved file ${saved}; got:\n${out}`).toBe(true);
  });
});
