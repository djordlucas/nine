/**
 * Package ollama implements embed.Embedder using Ollama's /api/embeddings
 * endpoint.
 */

const defaultEndpoint = "http://localhost:11434";

/** requestTimeoutMs mirrors Go's http.Client{Timeout: 30 * time.Second}. */
const requestTimeoutMs = 30_000;

/** Embedder calls Ollama's embedding API. */
export class Embedder {
  private model: string;
  private endpoint: string;

  constructor(model: string, endpoint: string) {
    if (endpoint === "") {
      endpoint = defaultEndpoint;
    }
    this.model = model;
    this.endpoint = endpoint;
  }

  /**
   * Embed sends text to Ollama and returns the embedding vector. The caller's
   * AbortSignal (Go's context) and a 30s overall timeout (the Go http.Client
   * timeout) both apply to the request, including reading the body.
   */
  async embed(signal: AbortSignal | undefined, text: string): Promise<number[]> {
    const body = JSON.stringify({ model: this.model, prompt: text });

    const timeout = AbortSignal.timeout(requestTimeoutMs);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;

    const resp = await fetch(this.endpoint + "/api/embeddings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: sig,
    });

    // Go reads the whole body before checking the status; keep that order.
    const raw = await resp.text();
    if (resp.status !== 200) {
      throw new Error(`ollama ${resp.status}: ${raw}`);
    }

    let result: { embedding?: unknown };
    try {
      result = JSON.parse(raw) as { embedding?: unknown };
    } catch (err) {
      throw new Error(`parse embedding: ${(err as Error).message}`);
    }
    const emb = result.embedding;
    if (emb === undefined || emb === null) {
      // Go leaves the field a nil slice, which hits the empty check below.
      throw new Error("ollama returned empty embedding");
    }
    if (!Array.isArray(emb)) {
      throw new Error(`parse embedding: json: cannot unmarshal ${Array.isArray(emb) ? "array" : typeof emb} into []float32`);
    }
    const vec: number[] = [];
    for (const x of emb as unknown[]) {
      if (x === null) {
        vec.push(0); // Go: unmarshaling null into a float32 is a no-op (zero value)
        continue;
      }
      if (typeof x !== "number") {
        throw new Error(`parse embedding: json: cannot unmarshal ${typeof x} into float32`);
      }
      vec.push(Math.fround(x)); // Go decodes into []float32
    }
    if (vec.length === 0) {
      throw new Error("ollama returned empty embedding");
    }
    return vec;
  }
}

/** newEmbedder (Go: New) creates an Embedder. Pass empty endpoint to use the default Ollama address. */
export function newEmbedder(model: string, endpoint: string): Embedder {
  return new Embedder(model, endpoint);
}
