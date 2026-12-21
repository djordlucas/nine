import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import * as llm from "../index.js";
import { newProvider } from "./ollama.js";

// newProvider types as the plain LlmProvider; the ollama adapter additionally
// implements ThinkingAware, which these tests exercise.
type ThinkingProbe = ReturnType<typeof newProvider> & {
  supportsThinking(signal: AbortSignal | undefined): Promise<boolean>;
};

interface Server {
  url: string;
  close: () => void;
}

async function startNDJSON(lines: string[], status = 0): Promise<Server & { body: () => string }> {
  let gotBody = "";
  return await new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/api/show") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(`{"capabilities":["completion","tools","thinking"]}`);
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        gotBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(status !== 0 ? status : 200, { "Content-Type": "application/x-ndjson" });
        res.end(lines.map((ln) => ln + "\n").join(""));
      });
    });
    srv.listen(0, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
        close: () => srv.close(),
        body: () => gotBody,
      }),
    );
  });
}

function userMsg(text: string): llm.Message {
  return { Role: "user", Text: text, ToolCalls: null, ToolResults: null };
}

describe("ollama Provider.complete", () => {
  it("streams content to onChunk in order", async () => {
    const s = await startNDJSON([
      `{"message":{"role":"assistant","content":"Hello"},"done":false}`,
      `{"message":{"role":"assistant","content":", world"},"done":false}`,
      `{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop"}`,
    ]);
    try {
      const p = newProvider("qwen3", s.url, 0, false, 0) as unknown as ThinkingProbe;
      const chunks: string[] = [];
      const resp = await p.complete(undefined, {
        system: "be brief",
        messages: [userMsg("hi")],
        onChunk: (c: string) => chunks.push(c),
      } as llm.Request);
      expect(resp.text).toBe("Hello, world");
      expect(chunks.join("")).toBe("Hello, world");
      expect(chunks).toHaveLength(2);
      expect(resp.stopReason).toBe("end_turn");

      const req = JSON.parse(s.body()) as {
        model: string;
        stream: boolean;
        messages: Array<{ role: string; content: string }>;
      };
      expect(req.model).toBe("qwen3");
      expect(req.stream).toBe(true);
      expect(req.messages).toHaveLength(2);
      expect(req.messages[0]?.role).toBe("system");
      expect(req.messages[0]?.content).toBe("be brief");
      expect(req.messages[1]?.content).toBe("hi");
    } finally {
      s.close();
    }
  });

  it("routes thinking tokens to onThinkingChunk only", async () => {
    const s = await startNDJSON([
      `{"message":{"role":"assistant","thinking":"Let me "},"done":false}`,
      `{"message":{"role":"assistant","thinking":"consider..."},"done":false}`,
      `{"message":{"role":"assistant","content":"Answer"},"done":false}`,
      `{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop"}`,
    ]);
    try {
      const p = newProvider("qwen3", s.url, 0, true, 0) as unknown as ThinkingProbe;
      const thinking: string[] = [];
      const chunks: string[] = [];
      const resp = await p.complete(undefined, {
        messages: [userMsg("hi")],
        onChunk: (c: string) => chunks.push(c),
        onThinkingChunk: (c: string) => thinking.push(c),
      } as llm.Request);
      expect(thinking.join("")).toBe("Let me consider...");
      expect(resp.text).toBe("Answer");
      expect(chunks.join("")).toBe("Answer");

      const req = JSON.parse(s.body()) as { think: boolean; messages: Array<{ content: string }> };
      expect(req.think).toBe(true);
      expect(req.messages).toHaveLength(1);
      expect(req.messages[0]?.content).not.toContain("/no_think");
    } finally {
      s.close();
    }
  });

  it("parses tool calls and XML-escapes tool descriptions", async () => {
    const s = await startNDJSON([
      `{"message":{"role":"assistant","tool_calls":[{"id":"c1","function":{"name":"get_weather","arguments":{"city":"Paris"}}}]},"done":false}`,
      `{"message":{"role":"assistant","content":""},"done":true,"done_reason":"tool_calls"}`,
    ]);
    try {
      const p = newProvider("qwen3", s.url, 0, false, 0) as unknown as ThinkingProbe;
      const resp = await p.complete(undefined, {
        messages: [userMsg("weather in Paris?")],
        tools: [
          {
            name: "get_weather",
            description: "Get weather for a <city>.",
            input_schema: { type: "object", properties: { city: { type: "string" } } },
          },
        ],
      } as llm.Request);
      expect(resp.toolCalls).toHaveLength(1);
      const tc = resp.toolCalls![0]!;
      expect(tc.ID).toBe("c1");
      expect(tc.Name).toBe("get_weather");
      expect(JSON.stringify(tc.input)).toContain("Paris");
      expect(resp.stopReason).toBe("tool_use");

      const req = JSON.parse(s.body()) as { tools: Array<{ function: { name: string; description: string } }> };
      expect(req.tools).toHaveLength(1);
      expect(req.tools[0]?.function.name).toBe("get_weather");
      expect(req.tools[0]?.function.description).not.toMatch(/[<>]/);
    } finally {
      s.close();
    }
  });

  it("maps done_reason=length to max_tokens", async () => {
    const s = await startNDJSON([`{"message":{"content":"cut off"},"done":true,"done_reason":"length"}`]);
    try {
      const p = newProvider("qwen3", s.url, 0, false, 0) as unknown as ThinkingProbe;
      const resp = await p.complete(undefined, { messages: [userMsg("x")] } as llm.Request);
      expect(resp.stopReason).toBe("max_tokens");
    } finally {
      s.close();
    }
  });

  it("forwards num_ctx in options", async () => {
    const s = await startNDJSON([`{"message":{"content":"ok"},"done":true}`]);
    try {
      const p = newProvider("qwen3", s.url, 4096, false, 0) as unknown as ThinkingProbe;
      await p.complete(undefined, { messages: [userMsg("x")] } as llm.Request);
      const req = JSON.parse(s.body()) as { options?: { num_ctx: number } };
      expect(req.options?.num_ctx).toBe(4096);
    } finally {
      s.close();
    }
  });

  it("surfaces an HTTP error body", async () => {
    const s = await startNDJSON([`{"error":"model not found"}`], 500);
    try {
      const p = newProvider("qwen3", s.url, 0, false, 0) as unknown as ThinkingProbe;
      await expect(p.complete(undefined, { messages: [userMsg("x")] } as llm.Request)).rejects.toThrow(
        /model not found/,
      );
    } finally {
      s.close();
    }
  });

  it("surfaces an in-stream error", async () => {
    const s = await startNDJSON([`{"error":"context canceled"}`]);
    try {
      const p = newProvider("qwen3", s.url, 0, false, 0) as unknown as ThinkingProbe;
      await expect(p.complete(undefined, { messages: [userMsg("x")] } as llm.Request)).rejects.toThrow(
        /context canceled/,
      );
    } finally {
      s.close();
    }
  });

  it("honors the configured timeout", async () => {
    const s = await new Promise<Server>((resolve) => {
      const srv = http.createServer((req, res) => {
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.write(`{"message":{"role":"assistant","content":"partial"},"done":false}\n`);
        // Never send the terminating done chunk: the client must give up.
        req.on("close", () => res.end());
      });
      srv.listen(0, "127.0.0.1", () =>
        resolve({
          url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
          close: () => srv.close(),
        }),
      );
    });
    try {
      const p = newProvider("qwen3", s.url, 0, false, 1) as unknown as ThinkingProbe;
      const start = Date.now();
      await expect(p.complete(undefined, { messages: [userMsg("x")] } as llm.Request)).rejects.toThrow();
      expect(Date.now() - start).toBeLessThan(30_000);
    } finally {
      s.close();
    }
  });

  it("supports a per-request think override in both directions", async () => {
    const s = await startNDJSON([
      `{"message":{"role":"assistant","tool_calls":[{"id":"c1","function":{"name":"get_weather","arguments":{"city":"Montreal"}}}]},"done":false}`,
      `{"message":{"role":"assistant","content":""},"done":true,"done_reason":"tool_calls"}`,
    ]);
    try {
      const tools: llm.ToolDef[] = [
        {
          name: "get_weather",
          description: "Get weather for a <city>.",
          input_schema: { type: "object", properties: { city: { type: "string" } } },
        },
      ];
      // Provider thinking disabled, request enables it.
      const p = newProvider("qwen3", s.url, 0, false, 0) as unknown as ThinkingProbe;
      const resp = await p.complete(undefined, {
        messages: [userMsg("weather in Montreal?")],
        think: true,
        tools,
      } as llm.Request);
      expect(resp.thinkingUsed).toBe(true);
      expect((JSON.parse(s.body()) as { think: boolean }).think).toBe(true);

      // Provider thinking enabled, request disables it.
      const p2 = newProvider("qwen3", s.url, 0, true, 0) as unknown as ThinkingProbe;
      const resp2 = await p2.complete(undefined, {
        messages: [userMsg("weather in Montreal?")],
        think: false,
        tools,
      } as llm.Request);
      expect(resp2.thinkingUsed).toBe(false);
      expect((JSON.parse(s.body()) as { think: boolean }).think).toBe(false);
    } finally {
      s.close();
    }
  });

  it("reports usage from the final chunk only", async () => {
    const s = await startNDJSON([
      `{"message":{"role":"assistant","content":"a"},"done":false,"prompt_eval_count":1,"eval_count":1}`,
      `{"message":{"role":"assistant","content":"b"},"done":true,"done_reason":"stop","prompt_eval_count":900,"eval_count":12}`,
    ]);
    try {
      const p = newProvider("qwen3", s.url, 0, false, 0) as unknown as ThinkingProbe;
      const resp = await p.complete(undefined, { messages: [userMsg("hi")] } as llm.Request);
      expect(resp.usage.inputTokens).toBe(900);
      expect(resp.usage.outputTokens).toBe(12);
    } finally {
      s.close();
    }
  });

  it("leaves usage zero when the provider reports none", async () => {
    const s = await startNDJSON([
      `{"message":{"role":"assistant","content":"Hi"},"done":true,"done_reason":"stop"}`,
    ]);
    try {
      const p = newProvider("qwen3", s.url, 0, false, 0) as unknown as ThinkingProbe;
      const resp = await p.complete(undefined, { messages: [userMsg("hi")] } as llm.Request);
      expect(resp.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    } finally {
      s.close();
    }
  });
});

describe("ollama supportsThinking", () => {
  it("probes /api/show once and caches", async () => {
    let counter = 0;
    const s = await new Promise<Server>((resolve) => {
      const srv = http.createServer((_req, res) => {
        counter++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(`{"capabilities":["completion","thinking"]}`);
      });
      srv.listen(0, "127.0.0.1", () =>
        resolve({
          url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
          close: () => srv.close(),
        }),
      );
    });
    try {
      const p = newProvider("qwen3", s.url, 0, true, 0) as unknown as ThinkingProbe;
      expect(await p.supportsThinking(undefined)).toBe(true);
      await p.supportsThinking(undefined);
      expect(counter).toBe(1); // cached
    } finally {
      s.close();
    }
  });

  it("reports false without the capability, and when unreachable", async () => {
    const s = await new Promise<Server>((resolve) => {
      const srv = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(`{"capabilities":["completion"]}`);
      });
      srv.listen(0, "127.0.0.1", () =>
        resolve({
          url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
          close: () => srv.close(),
        }),
      );
    });
    try {
      const p2 = newProvider("qwen3", s.url, 0, false, 0) as unknown as ThinkingProbe;
      expect(await p2.supportsThinking(undefined)).toBe(false);
    } finally {
      s.close();
    }
    const p3 = newProvider("qwen3", "invalid!", 0, true, 0) as unknown as ThinkingProbe;
    expect(await p3.supportsThinking(undefined)).toBe(false);
  });
});
