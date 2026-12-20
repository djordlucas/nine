/**
 * The Go repo's internal/webui served the v1 web UI from an embedded dist/.
 * ninev2 ships only web2 (copied as-is at web2/, served by src/api/webui2.ts),
 * so the v1 handler is a 404 stub — kept so api/server.ts's WebUI switch keeps
 * its shape.
 */
import type { Handler } from "../api/server.js";

export function handler(): Handler {
  return (w) => {
    w.writeHead(404);
    w.setHeader?.("content-type", "text/plain; charset=utf-8");
    w.write("the v1 web UI is not part of ninev2; use the web2 UI\n");
    w.end();
  };
}
