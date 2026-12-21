import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import * as llm from "../index.js";
import { newProvider } from "./mlx.js";
import { RateLimitError } from "../ratelimit.js";

// sseServer answers /v1/chat/completions with SSE lines and captures the raw
// request body it received.
async function sseServer(lines: string[], status = 0): Promise<{ url: string; close: () => void; body: () => string }> {
  let gotBody = "";
  return await new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        gotBody = Buffer.concat(chunks).toString("utf8");
        if (status !== 0) {
          // HTTP errors come back as a plain JSON envelope, not SSE.
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(lines.map((ln) => ln + "\n").join(""));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(lines.map((ln) => "data: " + ln + "\n\n").join("") + "data: [DONE]\n\n");
      });
    });
    srv.listen(0, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`,
        close: () => srv.close(),
        body: () => gotBody,
      }),
    );
  });
}

function userMsg(text: string): llm.Message {
  return { Role: "user", Text: text, ToolCalls: null, ToolResults: null };
}

// argDelta builds one streamed tool-call arguments delta without hand-escaping.
function argDelta(text: string): string {
  return `{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":${JSON.stringify(text)}}}]}}]}`;
}

describe("mlx Provider.complete", () => {
  it("streams text and usage, requesting stream_options.include_usage", async () => {
    const s = await sseServer([
      `{"choices":[{"delta":{"role":"assistant","content":"Hel"}}]}`,
      `{"choices":[{"delta":{"content":"lo"}}]}`,
      `{"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":2,"total_tokens":13}}`,
    ]);
    try {
      const p = newProvider("mlx-community/Qwen3.5-4B-4bit", s.url, 0);
      const chunks: string[] = [];
      const resp = await p.complete(undefined, {
        system: "be terse",
        messages: [userMsg("hi")],
        onChunk: (c: string) => chunks.push(c),
      } as llm.Request);
      expect(resp.text).toBe("Hello");
      expect(chunks.join("")).toBe("Hello");
      expect(resp.stopReason).toBe("end_turn");
      expect(resp.usage).toEqual({ inputTokens: 11, outputTokens: 2 });

      const req = JSON.parse(s.body()) as {
        model: string;
        stream: boolean;
        stream_options?: { include_usage: boolean };
        messages: Array<{ role: string; content: string }>;
      };
      expect(req.model).toBe("mlx-community/Qwen3.5-4B-4bit");
      expect(req.stream).toBe(true);
      expect(req.stream_options?.include_usage).toBe(true);
      expect(req.messages).toHaveLength(2);
      expect(req.messages[0]?.role).toBe("system");
      expect(req.messages[1]?.content).toBe("hi");
    } finally {
      s.close();
    }
  });

  it("accumulates streamed tool-call deltas", async () => {
    const s = await sseServer([
      `{"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_weather","arguments":""}}]}}]}`,
      argDelta('{"city":'),
      argDelta('"Paris"'),
      argDelta('}'),
      `{"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":20,"completion_tokens":9,"total_tokens":29}}`,
    ]);
    try {
      const p = newProvider("m", s.url, 0);
      const resp = await p.complete(undefined, {
        messages: [userMsg("weather?")],
        tools: [
          {
            name: "get_weather",
            description: "Get weather",
            input_schema: { type: "object", properties: { city: { type: "string" } } },
          },
        ],
      } as llm.Request);
      expect(resp.stopReason).toBe("tool_use");
      expect(resp.toolCalls).toHaveLength(1);
      const tc = resp.toolCalls![0]!;
      expect(tc.ID).toBe("call_1");
      expect(tc.Name).toBe("get_weather");
      expect(tc.input).toEqual({ city: "Paris" });

      const req = JSON.parse(s.body()) as { tools?: Array<{ function: { name: string } }> };
      expect(req.tools?.[0]?.function.name).toBe("get_weather");
    } finally {
      s.close();
    }
  });

  it("round-trips prior tool calls and tool results", async () => {
    const s = await sseServer([`{"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}`]);
    try {
      const p = newProvider("m", s.url, 0);
      await p.complete(undefined, {
        messages: [
          userMsg("weather?"),
          { Role: "assistant", Text: "", ToolCalls: [{ ID: "call_1", Name: "get_weather", input: { city: "Paris" } }], ToolResults: null },
          { Role: "user", Text: "", ToolCalls: null, ToolResults: [{ ToolCallID: "call_1", Content: "sunny", IsError: false }] },
        ],
      } as llm.Request);

      const raw = JSON.parse(s.body()) as {
        messages: Array<{
          role: string;
          content: string;
          tool_call_id?: string;
          tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
        }>;
      };
      expect(raw.messages).toHaveLength(3);
      const asst = raw.messages[1]!;
      expect(asst.tool_calls).toHaveLength(1);
      expect(asst.tool_calls![0]!.id).toBe("call_1");
      expect(asst.tool_calls![0]!.function.arguments).toEqual({ city: "Paris" });
      const tool = raw.messages[2]!;
      expect(tool.role).toBe("tool");
      expect(tool.tool_call_id).toBe("call_1");
      expect(tool.content).toBe("sunny");
    } finally {
      s.close();
    }
  });

  it("maps finish_reason=length to max_tokens", async () => {
    const s = await sseServer([`{"choices":[{"delta":{"content":"partial"},"finish_reason":"length"}]}`]);
    try {
      const p = newProvider("m", s.url, 0);
      const resp = await p.complete(undefined, { maxTokens: 4, messages: [userMsg("go")] } as llm.Request);
      expect(resp.stopReason).toBe("max_tokens");
    } finally {
      s.close();
    }
  });

  it("surfaces an HTTP error's message", async () => {
    const s = await sseServer(
      [`{"error":{"message":"model 'nope' not found","type":"invalid_request_error"}}`],
      404,
    );
    try {
      const p = newProvider("nope", s.url, 0);
      await expect(p.complete(undefined, { messages: [userMsg("hi")] } as llm.Request)).rejects.toThrow(
        /model 'nope' not found/,
      );
    } finally {
      s.close();
    }
  });

  it("reports a 429 as a RateLimitError for mlx", async () => {
    const s = await sseServer([`{"error":{"message":"slow down","type":"rate_limit_error"}}`], 429);
    try {
      const p = newProvider("m", s.url, 0);
      const err = await p.complete(undefined, { messages: [userMsg("hi")] } as llm.Request).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(RateLimitError);
      expect((err as RateLimitError).provider).toBe("mlx");
    } finally {
      s.close();
    }
  });
});
