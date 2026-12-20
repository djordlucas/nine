/**
 * Package ollama implements the llm.Provider interface using Ollama's /api/chat endpoint.
 */
import { log } from "../../util/logger.js";
import { value as logsafeValue } from "../../logsafe/logsafe.js";
import { Mutex } from "../../util/mutex.js";
import { RateLimitError, retryAfter } from "../ratelimit.js";
import { sanitizeRawMessage } from "../json_validate.js";
import type { Message, Provider as LlmProvider, Request, Response, ThinkingAware, ToolCall, Usage } from "../provider.js";

const defaultEndpoint = "http://localhost:11434";

// defaultTimeout bounds a single /api/chat call when the operator sets no
// [llm].timeout_seconds. It is generous because a local model on CPU can
// take minutes to answer a long prompt. (300 * time.Second, in ms.)
const defaultTimeoutMs = 300_000;

// probeTimeout bounds one capability probe. /api/show reads metadata and
// never loads the model, so it answers in milliseconds on a healthy Ollama;
// the chat timeout (up to none at all) is the wrong bound for it, and a turn
// must not stall on a capability question. (10 * time.Second, in ms.)
const probeTimeoutMs = 10_000;

// probeBackoff is the minimum gap between capability probes once one comes
// back inconclusive. It paces retries at roughly one per inner LLM call,
// which is the useful rate: both the agent loop and Complete ask on every
// call, and a burst of sub-agents can ask at once, but an endpoint that
// blackholes the request costs probeTimeout each time it is asked.
// (2 * time.Second, in ms.)
const probeBackoffMs = 2_000;

// Go's http.Client{Timeout} is a whole-request bound (headers + body), which
// is what AbortSignal.timeout gives fetch; combine it with the caller's
// signal. timeoutMs <= 0 disables the timeout entirely (Go Timeout: 0).
function combineTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal | undefined {
  if (timeoutMs <= 0) return signal;
  const t = AbortSignal.timeout(timeoutMs);
  return signal !== undefined ? AbortSignal.any([signal, t]) : t;
}

// scanLines reads newline-delimited lines from a response body, mimicking
// bufio.Scanner with scanner.Buffer(make([]byte, 1<<20), 1<<20): lines split
// on \n with a trailing \r stripped, and a line of maxLineBytes or more fails
// the scan with "token too long" (bufio.ErrTooLong).
async function* scanLines(body: AsyncIterable<Uint8Array>, maxLineBytes: number): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  for await (const chunk of body) {
    if (buf.length === 0) {
      buf = chunk;
    } else {
      const merged = new Uint8Array(buf.length + chunk.length);
      merged.set(buf, 0);
      merged.set(chunk, buf.length);
      buf = merged;
    }
    let idx: number;
    while ((idx = buf.indexOf(0x0a)) >= 0) {
      let line = buf.subarray(0, idx);
      buf = buf.subarray(idx + 1);
      if (line.length >= maxLineBytes) throw new Error("bufio.Scanner: token too long");
      if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
      yield decoder.decode(line);
    }
  }
  if (buf.length > 0) {
    if (buf.length >= maxLineBytes) throw new Error("bufio.Scanner: token too long");
    if (buf[buf.length - 1] === 0x0d) buf = buf.subarray(0, buf.length - 1);
    yield decoder.decode(buf);
  }
}

// ollama raises the scanner buffer to 1 MiB.
const maxLineBytes = 1 << 20;

// Provider calls the Ollama chat API.
export class Provider implements ThinkingAware {
  private model: string;
  private endpoint: string;
  private numCtx: number; // 0 means use Ollama's default
  private thinking: boolean; // when true, request and stream extended thinking traces
  private timeoutMs: number;

  // For model-native thinking mode detection, all guarded by thinkMu.
  // thinkKnown is set only by a probe that got an answer out of Ollama, so an
  // inconclusive one (Ollama not up yet, the model not pulled yet, a dropped
  // connection) is retried on a later call instead of standing as a verdict
  // for the life of the process. thinkProbedAtMs is when the last inconclusive
  // probe ran, and paces the retries.
  private thinkMu = new Mutex();
  private thinkCap = false;
  private thinkKnown = false;
  private thinkProbedAtMs = 0;

  constructor(model: string, endpoint: string, numCtx: number, thinking: boolean, timeoutMs: number) {
    this.model = model;
    this.endpoint = endpoint;
    this.numCtx = numCtx;
    this.thinking = thinking;
    this.timeoutMs = timeoutMs;
  }

  // Complete sends a streaming request to the Ollama chat API and accumulates the result.
  // It always streams because stream:false hangs on thinking models like Qwen3.
  //
  // When the provider has thinking enabled, it sets think:true and surfaces the
  // model's reasoning tokens via req.onThinkingChunk (never folded into the reply
  // text). When thinking is disabled, /no_think is prepended to the last user
  // message to suppress the extended thinking phase entirely.
  async complete(signal: AbortSignal | undefined, req: Request): Promise<Response> {
    const messages: ChatMessage[] = [];
    if (req.system) {
      messages.push({ role: "system", content: req.system });
    }
    for (const m of req.messages ?? []) {
      messages.push(...convertMessage(m));
    }

    const chatRequestBody: ChatRequest = {
      model: this.model,
      messages,
      stream: true,
    };

    let thinkingOn = false;
    if (await this.supportsThinking(signal)) {
      let think = this.thinking; // use the provider's default thinking behavior
      if (req.think !== undefined) {
        think = req.think; // per-request override
      }
      chatRequestBody.think = think;
      thinkingOn = think;
    }

    // Set the model context window size if specified. Ollama's default is used when numCtx is 0.
    if (this.numCtx > 0) {
      chatRequestBody.options = { num_ctx: this.numCtx };
    }

    if (req.tools !== undefined && req.tools.length > 0) {
      chatRequestBody.tools = req.tools.map((t) => {
        let params = t.input_schema;
        if (params === undefined) {
          params = { type: "object" };
        }
        return {
          type: "function",
          function: {
            name: t.name,
            description: escapeXMLChars(t.description),
            parameters: params,
          },
        };
      });
    }

    const res = await fetch(this.endpoint + "/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(chatRequestBody),
      signal: combineTimeout(signal, this.timeoutMs),
    });

    if (res.status !== 200) {
      let errResp: { error?: string } = {};
      try {
        errResp = JSON.parse(await res.text()) as { error?: string };
      } catch {
        // not a JSON error body
      }
      if (res.status === 429) {
        // Ollama Cloud and proxies in front of Ollama rate-limit.
        throw new RateLimitError("ollama", retryAfter(res.headers, new Date()), errResp.error ?? "");
      }
      if (errResp.error) {
        throw new Error(`ollama ${res.status}: ${errResp.error}`);
      }
      throw new Error(`ollama ${res.status}`);
    }

    let content = "";
    let doneReason = "";
    const toolCalls: ToolCall[] = [];
    let usage: Usage = { inputTokens: 0, outputTokens: 0 };

    // Process streaming chunks from the Ollama API. Each chunk may contain text, tool calls, and/or thinking tokens.
    const stream = res.body ?? new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
    try {
      for await (const line of scanLines(stream, maxLineBytes)) {
        let chunk: StreamChunk;
        try {
          chunk = JSON.parse(line) as StreamChunk;
        } catch {
          continue;
        }
        if (chunk.error) {
          throw new StreamError(`ollama: ${chunk.error}`);
        }

        // emit thinking chunks to the client
        if (chunk.message?.thinking && req.onThinkingChunk !== undefined) {
          req.onThinkingChunk(chunk.message.thinking);
        }

        if (chunk.message?.content) {
          content += chunk.message.content;
          req.onChunk?.(chunk.message.content);
        }
        // Tool calls can appear in any chunk, not just the final one.
        const calls = chunk.message?.tool_calls ?? [];
        for (let i = 0; i < calls.length; i++) {
          const tc = calls[i]!;
          let id = tc.id;
          if (id === undefined || id === "") {
            id = `call_${i}`;
          }
          // Sanitize Input to avoid journal marshal errors from invalid JSON
          toolCalls.push({
            ID: id,
            Name: tc.function?.name ?? "",
            input: sanitizeRawMessage(tc.function?.arguments),
          });
        }
        if (chunk.done) {
          doneReason = chunk.done_reason ?? "";
          // Counts ride on the final chunk only. eval_count covers generated
          // tokens including thinking, which is what the model was charged for.
          usage = {
            inputTokens: chunk.prompt_eval_count ?? 0,
            outputTokens: chunk.eval_count ?? 0,
          };
          break;
        }
      }
    } catch (err) {
      if (err instanceof StreamError) throw err;
      throw new Error(`read stream: ${(err as Error).message}`);
    }

    const result: Response = {
      text: content,
      toolCalls: toolCalls.length > 0 ? toolCalls : null,
      thinkingUsed: thinkingOn,
      usage,
      stopReason: "",
    };

    // Stop reason detection
    switch (doneReason) {
      case "tool_calls":
        result.stopReason = "tool_use";
        break;
      case "length":
        result.stopReason = "max_tokens";
        break;
      default:
        result.stopReason = "end_turn";
    }
    if (toolCalls.length > 0) {
      result.stopReason = "tool_use";
    }

    return result;
  }

  // supportsThinking reports whether the model supports native thinking mode.
  // It asks Ollama what the model can do and caches the answer, which cannot
  // change while the process runs: the model is fixed per Provider.
  //
  // A probe that fails to get an answer is NOT an answer. It reports false for
  // now — the conservative reading, since think:true on an incapable model is a
  // 400 — but it is not cached, so a Nine that started before Ollama did, or
  // before the model was pulled, picks the capability up on a later call instead
  // of insisting for the rest of its life that a thinking model cannot think.
  // Retries are paced by probeBackoff.
  async supportsThinking(signal: AbortSignal | undefined): Promise<boolean> {
    void signal; // the probe detaches from the caller's cancellation; see modelCapabilities
    return await this.thinkMu.withLock(async () => {
      if (this.thinkKnown) {
        return this.thinkCap;
      }
      if (Date.now() - this.thinkProbedAtMs < probeBackoffMs) {
        return false;
      }
      this.thinkProbedAtMs = Date.now();

      let caps: string[];
      try {
        caps = await this.modelCapabilities();
      } catch (err) {
        // Warn rather than stay silent: "no thinking trace" and "Nine could not
        // ask" look identical from the outside, and this is the only place that
        // can tell them apart. Both values go through logsafe.value, which strips
        // the control characters a forged log line would need.
        log.warn(
          "could not read model capabilities from Ollama; assuming no native thinking for now",
          "model",
          logsafeValue(this.model),
          "err",
          logsafeValue((err as Error).message),
        );
        return false;
      }

      this.thinkCap = caps.includes(thinkingCapabilityName);
      this.thinkKnown = true;
      return this.thinkCap;
    });
  }

  // modelCapabilities reads the model's capability list from Ollama's /api/show.
  // An error means Ollama could not be asked, which the caller must not confuse
  // with an answer that omits a capability.
  private async modelCapabilities(): Promise<string[]> {
    // A capability belongs to the model, not to the turn that happened to ask
    // first: a cancelled turn must not be what decides it. Detached from the
    // caller's cancellation and bounded by probeTimeout instead.
    const probeSignal = combineTimeout(AbortSignal.timeout(probeTimeoutMs), this.timeoutMs);

    const res = await fetch(this.endpoint + "/api/show", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: this.model }),
      signal: probeSignal,
    });

    if (res.status !== 200) {
      throw new Error(`/api/show returned ${res.status} ${res.statusText}`);
    }

    let showResp: ShowResponse;
    try {
      showResp = JSON.parse(await res.text()) as ShowResponse;
    } catch (err) {
      throw new Error(`/api/show: decoding the response: ${(err as Error).message}`);
    }
    return showResp.capabilities ?? [];
  }
}

// StreamError carries an in-stream ollama error out of the scan loop so it is
// not re-wrapped as a read error.
class StreamError extends Error {}

// newProvider creates a Provider. Pass empty endpoint to use the default Ollama address.
// numCtx sets the model context window size; 0 uses Ollama's default. When
// thinking is true, the provider asks Ollama for extended thinking (think:true)
// and streams reasoning tokens via Request.onThinkingChunk; when false, thinking
// is suppressed with /no_think as before. timeoutSecs is the HTTP client timeout
// in seconds ([llm].timeout_seconds); 0 uses defaultTimeout and a negative value
// disables the timeout entirely, leaving cancellation to the caller's context.
export function newProvider(model: string, endpoint: string, numCtx: number, thinking: boolean, timeoutSecs: number): LlmProvider {
  if (endpoint === "") {
    endpoint = defaultEndpoint;
  }
  let timeoutMs = defaultTimeoutMs;
  if (timeoutSecs > 0) timeoutMs = timeoutSecs * 1000;
  else if (timeoutSecs < 0) timeoutMs = 0;
  return new Provider(model, endpoint, numCtx, thinking, timeoutMs);
}

// --- Ollama /api/chat wire types ---

interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ChatTool[];
  stream: boolean;
  think?: boolean; // enable extended thinking on capable models
  options?: ChatOptions;
}

interface ChatOptions {
  num_ctx?: number;
}

interface ChatMessage {
  role: string;
  content: string;
  thinking?: string; // streamed reasoning when think:true
  tool_calls?: OllamaToolCall[];
}

interface OllamaToolCall {
  id: string;
  function: OllamaToolCallFunction;
}

interface OllamaToolCallFunction {
  name: string;
  arguments?: unknown;
}

interface ChatTool {
  type: string;
  function: ToolFuncDef;
}

interface ToolFuncDef {
  name: string;
  description: string;
  parameters?: unknown;
}

interface StreamChunk {
  message?: ChatMessage;
  done_reason?: string;
  done?: boolean;
  error?: string;
  // Token accounting. Ollama reports these only on the final (done) chunk;
  // they are absent and therefore zero on every delta.
  prompt_eval_count?: number;
  eval_count?: number;
}

// ShowResponse is the response from /api/show, used to detect model capabilities (e.g. thinking support).
interface ShowResponse {
  capabilities?: string[];
}

// escapeXMLChars replaces angle brackets and ampersands so that tool
// descriptions don't produce malformed XML when Ollama renders them into
// Qwen3-family prompt templates that use XML for function definitions.
function escapeXMLChars(s: string): string {
  s = s.replaceAll("&", "&amp;");
  s = s.replaceAll("<", "&lt;");
  s = s.replaceAll(">", "&gt;");
  return s;
}

// convertMessage maps a llm.Message to one or more Ollama chat messages.
// Tool results each become their own "tool" role message.
function convertMessage(m: Message): ChatMessage[] {
  if (m.ToolResults !== null && m.ToolResults.length > 0) {
    return m.ToolResults.map((tr) => {
      let content = tr.Content;
      if (tr.IsError) {
        content = "error: " + content;
      }
      return { role: "tool", content };
    });
  }

  if (m.ToolCalls !== null && m.ToolCalls.length > 0) {
    const tcs: OllamaToolCall[] = m.ToolCalls.map((tc) => {
      // Sanitize Input: nil/invalid → {} so arguments is
      // always present and valid JSON for the API.
      let args = sanitizeRawMessage(tc.input);
      if (args === undefined) {
        args = {};
      }
      return { id: "", function: { name: tc.Name, arguments: args } };
    });
    return [{ role: m.Role, content: m.Text, tool_calls: tcs }];
  }

  return [{ role: m.Role, content: m.Text }];
}

const thinkingCapabilityName = "thinking";
