import { describe, expect, it } from "vitest";
import { newErrorMsg, newTextMsg } from "../protocol/messages.js";
import { TypeToolCall, TypeWorkerTokenValidate, type Msg } from "../protocol/types.js";
import { Context, Server, type Config } from "./server.js";
import { bearerTokenKey, validBearer } from "./auth_session.js";
import { apiServerAt, baseConfig, makeRequest, scriptedDaemon } from "./helpers.test.js";

// Port of internal/api/handlers_llm_test.go.
//
// fakeLLMDaemon answers worker_token_validate (token "wtok" is live) and
// tool_call llm_complete, recording the token the call carried.
function fakeLLMDaemon(gotToken: (t: string) => void): string {
  return scriptedDaemon((m: Msg): Msg[] => {
    switch (m.type) {
      case TypeWorkerTokenValidate:
        if (m.text === "wtok") {
          return [newTextMsg(TypeWorkerTokenValidate, `{"agent_id":"w1","role":"executor"}`)];
        }
        return [newErrorMsg("invalid or expired worker token")];
      case TypeToolCall:
        gotToken(m.token ?? "");
        return [newTextMsg(TypeToolCall, `{"text":"pong","stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":2}}`)];
      default:
        return [];
    }
  });
}

function newLLMTestServer(sock: string): Server {
  return new Server({
    apiConfig: baseConfig({ auth_token: "operator-token" }),
    socketPath: sock,
    version: "test",
    startTime: new Date(),
    webUI: "v2",
  } as Config);
}

describe("llm complete REST alias", () => {
  it("forwards the caller's bearer token to the daemon", async () => {
    let gotToken = "";
    const s = newLLMTestServer(fakeLLMDaemon((t) => (gotToken = t)));

    const ctx = Context.root().withValue(bearerTokenKey, "wtok");
    const resp = await s.llmComplete(ctx, {
      body: { system: "sys", messages: [{ role: "user", text: "hi" }] },
    } as never);
    expect(resp.status_code ?? 200).toBe(200);
    const out = resp as unknown as { text: string; usage: { input_tokens: number } };
    expect(out.text).toBe("pong");
    expect(gotToken).toBe("wtok");
  });

  it("accepts a live worker token, rejects a bad one, accepts the operator token", async () => {
    let gotToken = (_: string) => {};
    const s = newLLMTestServer(fakeLLMDaemon((t) => gotToken(t)));

    expect(await validBearer(s, makeRequest("GET", "/api/v1/status", { Authorization: "Bearer wtok" }))).toBe(true);
    expect(await validBearer(s, makeRequest("GET", "/api/v1/status", { Authorization: "Bearer nope" }))).toBe(false);
    expect(await validBearer(s, makeRequest("GET", "/api/v1/status", { Authorization: "Bearer operator-token" }))).toBe(true);
  });

  it("is reachable over HTTP with the operator token", async () => {
    const tokens: string[] = [];
    const sock = fakeLLMDaemon((t) => tokens.push(t));
    const base = await apiServerAt(sock, { auth_token: "operator-token" });

    const w = await fetch(`${base}/api/v1/llm/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer operator-token" },
      body: JSON.stringify({ system: "sys", messages: [{ role: "user", text: "hi" }] }),
    });
    expect(w.status).toBe(200);
    const out = (await w.json()) as { text: string };
    expect(out.text).toBe("pong");
    expect(tokens).toEqual(["operator-token"]);
  });
});
