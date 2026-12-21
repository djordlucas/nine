import { describe, expect, it } from "vitest";
import type { Msg } from "../protocol/types.js";
import { apiServerAt, doReq, errReply, scriptedDaemon, textReply } from "./helpers.test.js";

// Port of internal/api/data_endpoints_test.go.
//
// A workspace file is served as bytes no browser runs, with its version as the
// ETag; a write sends the body and the If-Match version to the daemon.
describe("workspace file endpoints", () => {
  it("serves, writes and refuses stale writes", async () => {
    let asked: Msg | undefined;
    const sock = scriptedDaemon((m) => {
      asked = m;
      const args = (m.tool_input ?? {}) as { path?: string; if_version?: string; content?: string };
      if (m.text === "read" && args.path === "page.html") {
        return textReply("workspace", {
          name: "page.html",
          path: "page.html",
          bytes: 15,
          modified: "2026-10-15T09:00:00Z",
          version: "v1",
          content: Buffer.from("<script></script>").toString("base64"),
        });
      }
      if (m.text === "read") {
        return errReply(`not found: ${args.path}`);
      }
      if (m.text === "write" && args.if_version === "stale") {
        return errReply("page.html: the file changed since it was read");
      }
      if (m.text === "write") {
        return textReply("workspace", {
          name: "page.html",
          path: args.path,
          bytes: (args.content ?? "").length,
          modified: "2026-10-15T09:01:00Z",
          version: "v2",
          trashed: "20261015T090100Z-ab",
        });
      }
      return errReply("unexpected");
    });
    const base = await apiServerAt(sock);

    const read = await doReq(base, "GET", "/api/v1/workspace/file?path=page.html&download=true");
    expect(read.status).toBe(200);
    expect(read.text).toBe("<script></script>");
    expect(read.headers["content-type"]).toBe("application/octet-stream");
    expect(read.headers["x-content-type-options"]).toBe("nosniff");
    expect(read.headers["content-security-policy"]).toBe("sandbox");
    expect(read.headers["etag"]).toBe(`"v1"`);
    expect(read.headers["content-disposition"]!.startsWith("attachment")).toBe(true);

    const missing = await doReq(base, "GET", "/api/v1/workspace/file?path=nope");
    expect(missing.status).toBe(404);

    const put = async (ifMatch?: string) => {
      const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
      if (ifMatch !== undefined) headers["If-Match"] = ifMatch;
      return doReq(base, "PUT", "/api/v1/workspace/file?path=page.html", "new body", headers);
    };

    const wrote = await put(`"v1"`);
    expect(wrote.status).toBe(200);
    const args = (asked!.tool_input ?? {}) as { content?: string; if_version?: string };
    expect(Buffer.from(args.content ?? "", "base64").toString()).toBe("new body");
    expect(args.if_version).toBe("v1");

    const stale = await put(`"stale"`);
    expect(stale.status).toBe(409);
  });
});

// Rows, a row change and a statement reach the daemon with their arguments;
// a refusal is the caller's 400 and an unknown table a 404.
describe("database endpoints", () => {
  it("maps rows, updates and statements", async () => {
    let asked: Msg | undefined;
    const sock = scriptedDaemon((m) => {
      asked = m;
      const args = (m.tool_input ?? {}) as { table?: string; offset?: number; limit?: number; sql?: string; rowid?: number; values?: Record<string, unknown> };
      if (args.table === "nope") {
        return errReply("table not found: nope");
      }
      if (m.text === "rows") {
        return textReply("database", { table: "seen", columns: ["url"], rowids: [4], rows: [["a"]], total: 1, offset: args.offset });
      }
      if (m.text === "run" && (args.sql ?? "").startsWith("ATTACH")) {
        return errReply("denied: attach is not allowed in the database");
      }
      return textReply("database", { columns: [], rows: [], write: true, changes: 1 });
    });
    const base = await apiServerAt(sock);

    const rows = await doReq(base, "GET", "/api/v1/database/tables/seen/rows?offset=10&limit=5");
    expect(rows.status).toBe(200);
    type rowsArgs = { table?: string; offset?: number; limit?: number };
    let args = (asked!.tool_input ?? {}) as rowsArgs;
    expect(args.table).toBe("seen");
    expect(args.offset).toBe(10);
    expect(args.limit).toBe(5);

    const unknown = await doReq(base, "GET", "/api/v1/database/tables/nope/rows");
    expect(unknown.status).toBe(404);

    const update = await doReq(base, "PATCH", "/api/v1/database/tables/seen/rows/4", `{"values":{"url":"b","n":null}}`);
    expect(update.status).toBe(200);
    expect(asked!.text).toBe("update");
    const upd = (asked!.tool_input ?? {}) as { rowid?: number; values?: Record<string, unknown> };
    expect(upd.rowid).toBe(4);
    expect(upd.values?.["url"]).toBe("b");
    expect("n" in (upd.values ?? {})).toBe(true);
    expect(upd.values?.["n"]).toBeNull();

    const attach = await doReq(base, "POST", "/api/v1/database/sql", `{"sql":"ATTACH DATABASE ':memory:' AS o"}`);
    expect(attach.status).toBe(400);
    const empty = await doReq(base, "POST", "/api/v1/database/sql", `{"sql":""}`);
    expect(empty.status).toBe(400);
  });
});
