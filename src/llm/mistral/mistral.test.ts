import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import * as llm from "../index.js";
import { newProvider } from "./mistral.js";
import { RateLimitError } from "../ratelimit.js";

type Handler = (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void;

function startServer(handler: Handler): Promise<{ url: string; close: () => void }> {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
  });
  return new Promise((resolve) =>
    srv.listen(0, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
        close: () => srv.close(),
      }),
    ),
  );
}

function sse(res: http.ServerResponse, data: string): void {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(data);
}

function userMsg(text: string): llm.Message {
  return { Role: "user", Text: text, ToolCalls: null, ToolResults: null };
}

describe("mistral Provider.complete", () => {
  it("sends auth, parses the stream, usage and stop reason", async () => {
    let gotAuth = "";
    const s = await startServer((req, body, res) => {
      gotAuth = String(req.headers["authorization"] ?? "");
      expect(req.headers["content-type"]).toBe("application/json");
      void body;
      sse(res, `data: {"choices":[{"delta":{"content":"Hello from Mistral"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n`);
    });
    try {
      const p = newProvider("mistral-tiny", s.url, "test-api-key", 30);
      const resp = await p.complete(undefined, {
        system: "You are a helpful assistant",
        messages: [userMsg("Hello")],
        maxTokens: 100,
      } as llm.Request);
      expect(gotAuth).toMatch(/^Bearer test-api-key/);
      expect(resp.text).toBe("Hello from Mistral");
      expect(resp.stopReason).toBe("end_turn");
      expect(resp.usage.inputTokens).toBe(10);
      expect(resp.usage.outputTokens).toBe(5);
    } finally {
      s.close();
    }
  });

  it("sends tools on the wire", async () => {
    const s = await startServer((_req, body, res) => {
      const parsed = JSON.parse(body) as { tools: unknown[] };
      expect(parsed.tools.length).toBeGreaterThan(0);
      sse(res, `data: {"choices":[{"delta":{"content":""},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":20,"completion_tokens":8,"total_tokens":28}}\n\n`);
    });
    try {
      const p = newProvider("mistral-small", s.url, "test-key", 30);
      await p.complete(undefined, {
        messages: [userMsg("What's the weather?")],
        tools: [{ name: "get_weather", description: "Get current weather", input_schema: { type: "object" } }],
      } as llm.Request);
    } finally {
      s.close();
    }
  });

  it("surfaces an auth error", async () => {
    const s = await startServer((_req, _body, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(`{"error":{"message":"Invalid API key","type":"invalid_request_error"}}`);
    });
    try {
      const p = newProvider("mistral-tiny", s.url, "invalid-key", 30);
      const err = (await p.complete(undefined, { messages: [userMsg("Hello")] } as llm.Request).catch(
        (e: unknown) => e,
      )) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/unauthorized|Invalid API key/);
    } finally {
      s.close();
    }
  });

  it("carries tool results through", async () => {
    const s = await startServer((_req, _body, res) => {
      sse(res, `data: {"choices":[{"delta":{"content":"result"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8}}\n\n`);
    });
    try {
      const p = newProvider("mistral-tiny", s.url, "test-key", 30);
      await p.complete(undefined, {
        messages: [
          userMsg("Get weather"),
          { Role: "assistant", Text: "", ToolCalls: [{ ID: "call_1", Name: "get_weather", input: {} }], ToolResults: null },
          { Role: "user", Text: "", ToolCalls: null, ToolResults: [{ ToolCallID: "call_1", Content: "25°C", IsError: false }] },
        ],
      } as llm.Request);
    } finally {
      s.close();
    }
  });

  it("accumulates streamed tool-call deltas", async () => {
    const s = await startServer((_req, _body, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function"}]}}]}\n\n` +
          `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"get_weather"}}]}}]}\n\n` +
          `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{"}}]}}]}\n\n` +
          `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"city\\":"}}]}}]}\n\n` +
          `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"Paris\\""}}]}}]}\n\n` +
          `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"}"}}]}}]}\n\n` +
          `data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n` +
          `data: [DONE]\n\n`,
      );
    });
    try {
      const p = newProvider("mistral-tiny", s.url, "test-key", 30);
      const resp = await p.complete(undefined, {
        messages: [userMsg("What's the weather in Paris?")],
        tools: [{ name: "get_weather", description: "Get current weather", input_schema: { type: "object", properties: { city: { type: "string" } } } }],
      } as llm.Request);

      expect(resp.toolCalls).toHaveLength(1);
      const tc = resp.toolCalls![0]!;
      expect(tc.ID).toBe("call_1");
      expect(tc.Name).toBe("get_weather");
      expect(JSON.stringify(tc.input)).toBe(JSON.stringify({ city: "Paris" }));
      expect(resp.stopReason).toBe("tool_use");
    } finally {
      s.close();
    }
  });

  it("always sends tool-call arguments, even when empty", async () => {
    const s = await startServer((_req, body, res) => {
      expect(body).toContain('"arguments"');
      sse(res, `data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n`);
    });
    try {
      const p = newProvider("mistral-tiny", s.url, "test-key", 30);
      await p.complete(undefined, {
        messages: [
          { Role: "assistant", Text: "", ToolCalls: [{ ID: "call_1", Name: "parameterless_tool" }], ToolResults: null },
        ],
      } as llm.Request);
    } finally {
      s.close();
    }
  });

  it("always sends tool parameters, even with no schema", async () => {
    const s = await startServer((_req, body, res) => {
      expect(body).toContain('"parameters"');
      sse(res, `data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n`);
    });
    try {
      const p = newProvider("mistral-tiny", s.url, "test-key", 30);
      await p.complete(undefined, {
        messages: [userMsg("hi")],
        tools: [{ name: "noop", description: "no args" }],
      } as llm.Request);
    } finally {
      s.close();
    }
  });

  it("reports a 429 as a RateLimitError with Retry-After and detail", async () => {
    const s = await startServer((_req, _body, res) => {
      res.writeHead(429, { "Retry-After": "12" });
      res.end(`{"error":{"message":"Requests rate limit exceeded"}}`);
    });
    try {
      const p = newProvider("m", s.url, "key", 5);
      const err = await p.complete(undefined, { messages: [userMsg("hi")] } as llm.Request).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(RateLimitError);
      const rl = err as RateLimitError;
      expect(rl.retryAfterMs).toBe(12_000);
      expect(rl.detail).toBe("Requests rate limit exceeded");
    } finally {
      s.close();
    }
  });
});
