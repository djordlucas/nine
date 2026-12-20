// Ported from internal/webui2/webui2.go — serves UI v2: the brutalist
// redesign built from web2/ into its own dist/, served when [webui] ui = "v2".
// Like v1, the app reaches Nine only through /api/v1 and /ws/v1.
//
// The Go original embeds web2/dist and delegates to webui.HandlerFS for the
// security headers and caching policy; ninev2 has no embed, so dist/ is read
// from the repo root (web2/dist, next to docs/ and spec/) and HandlerFS's
// policy is ported inline below.
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { httpError, type Handler, type Request, type ResponseWriter } from "./server.js";

// The build output lives at the repo root, next to web2/; the same relative
// path works from src/api (vitest) and dist/api (build).
const distDir = fileURLToPath(new URL("../../web2/dist/", import.meta.url));

/**
 * contentSecurityPolicy allows only this origin: no inline script or style, no
 * third-party origin, and no framing. connect-src 'self' covers the WebSocket
 * on the same host.
 */
const contentSecurityPolicy =
  "default-src 'self'; script-src 'self'; style-src 'self'; " +
  "img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; " +
  "base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

// Go's mime.TypeByExtension built-ins (the types a Vite build emits).
const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".webmanifest": "application/manifest+json",
};

/**
 * Handler serves the v2 build from web2/dist with the same security headers
 * and caching policy as v1 (webui.HandlerFS).
 *
 * A file under assets/ is content-hashed by the build, so it is cached for
 * good; any other path that names no file is a client-side route and gets
 * index.html, which is never cached, so a new release is picked up on the next
 * load.
 */
export function handler(): Handler {
  return async (w: ResponseWriter, r: Request): Promise<void> => {
    const h = w.header;
    h.set("Content-Security-Policy", contentSecurityPolicy);
    h.set("X-Content-Type-Options", "nosniff");
    h.set("Referrer-Policy", "no-referrer");
    h.set("X-Frame-Options", "DENY");

    if (r.method !== "GET" && r.method !== "HEAD") {
      h.set("Allow", "GET, HEAD");
      httpError(w, "method not allowed", 405);
      return;
    }

    // path.Clean("/"+r.URL.Path) with the leading "/" trimmed; normalize keeps
    // the name inside dist/ (".." collapses away).
    const name = path.posix.normalize("/" + r.url.pathname).replace(/^\/+/, "");
    if (name !== "" && name !== "index.html") {
      let st;
      try {
        st = await stat(path.join(distDir, name));
      } catch {
        st = null;
      }
      if (st && !st.isDirectory()) {
        if (name.startsWith("assets/")) {
          h.set("Cache-Control", "public, max-age=31536000, immutable");
        } else {
          h.set("Cache-Control", "no-cache");
        }
        const body = await readFile(path.join(distDir, name));
        const ext = path.posix.extname(name).toLowerCase();
        h.set("Content-Type", mimeTypes[ext] ?? "application/octet-stream");
        h.set("Content-Length", String(body.length));
        w.writeHeader(200);
        if (r.method === "HEAD") w.end();
        else w.end(body);
        return;
      }
      if (name.startsWith("assets/")) {
        // http.NotFound: plain-text 404.
        httpError(w, "404 page not found", 404);
        return;
      }
    }

    let index: Buffer;
    try {
      index = await readFile(path.join(distDir, "index.html"));
    } catch {
      httpError(w, "web UI not built", 404);
      return;
    }
    h.set("Cache-Control", "no-cache");
    h.set("Content-Type", "text/html; charset=utf-8");
    w.writeHeader(200);
    if (r.method === "HEAD") w.end();
    else w.end(index);
  };
}
