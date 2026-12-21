import { describe, expect, it } from "vitest";
import { exportServer, syncExportTools, type ExportClient, type ExportTool } from "./export.js";
import type { MCPServer } from "./server.js";

// fakeExportClient is the daemon surface the export proxies, scripted.
class fakeExportClient implements ExportClient {
  calls: string[] = [];
  args: string[] = [];
  constructor(
    public tools: ExportTool[],
    public out = "",
    public callErr: Error | null = null,
    public listErr: Error | null = null,
  ) {}
  async listTools(): Promise<ExportTool[]> {
    if (this.listErr !== null) throw this.listErr;
    return this.tools;
  }
  async callTool(tool: string, args: unknown): Promise<string> {
    this.calls.push(tool);
    this.args.push(JSON.stringify(args));
    if (this.callErr !== null) throw this.callErr;
    return this.out;
  }
}

async function call(srv: MCPServer, method: string, params?: unknown): Promise<{ raw: string }> {
  const msg = JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params !== undefined ? { params } : {}) });
  const resp = await srv.handleMessage(undefined, msg);
  return { raw: JSON.stringify(resp) };
}

// The gate from adr/modular_nine.md §10: tools/list equals the daemon's
// list_tools, and tools/call proxies plugin_call.
describe("export server", () => {
  it("lists the daemon's roster and proxies calls", async () => {
    const cl = new fakeExportClient(
      [
        { plugin: "core", name: "read_file", description: "read", input_schema: { type: "object" } },
        { plugin: "shell", name: "shell", description: "run" },
      ],
      "wrote /work/x",
    );
    const srv = await exportServer("nine", "test", cl);

    const { raw } = await call(srv, "tools/list");
    const list = JSON.parse(raw) as { result: { tools: Array<{ name: string; description: string; inputSchema: unknown }> } };
    expect(list.result.tools).toHaveLength(2);
    expect(list.result.tools[0]?.name).toBe("read_file");
    expect(list.result.tools[1]?.name).toBe("shell");
    expect(list.result.tools[0]?.description).toBe("read");
    expect(list.result.tools[0]?.inputSchema).toEqual({ type: "object" });

    const callResp = await call(srv, "tools/call", { name: "shell", arguments: { cmd: "echo hi" } });
    expect(callResp.raw).toContain("wrote /work/x");
    expect(cl.calls).toEqual(["shell"]);
    expect(cl.args).toEqual(['{"cmd":"echo hi"}']);
  });

  it("returns a tool error in-band", async () => {
    const cl = new fakeExportClient([{ plugin: "x", name: "shell", description: "" }], "", new Error("unknown tool: nope"));
    const srv = await exportServer("nine", "test", cl);
    const { raw } = await call(srv, "tools/call", { name: "shell", arguments: {} });
    expect(raw).toContain('"isError":true');
    expect(raw).toContain("unknown tool: nope");
  });

  it("refuses sampling and elicitation", async () => {
    const cl = new fakeExportClient([{ plugin: "x", name: "shell", description: "" }]);
    const srv = await exportServer("nine", "test", cl);
    for (const m of ["sampling/createMessage", "elicitation/create"]) {
      const { raw } = await call(srv, m, {});
      expect(raw).toContain("error");
    }
  });

  it("replaces the roster on sync", async () => {
    const cl = new fakeExportClient([{ plugin: "x", name: "a", description: "" }]);
    const srv = await exportServer("nine", "test", cl);

    cl.tools = [{ plugin: "x", name: "b", description: "" }, { plugin: "x", name: "c", description: "" }];
    await syncExportTools(srv, cl);
    const got = srv.listTools();
    expect(got.size).toBe(2);
    expect(got.has("a")).toBe(false);
    expect(got.has("b")).toBe(true);

    cl.listErr = new Error("daemon gone");
    await expect(syncExportTools(srv, cl)).rejects.toThrow();
  });
});
