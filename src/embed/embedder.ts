/**
 * Package embed defines the provider-agnostic text embedding interface.
 *
 * Port of internal/embed/embedder.go. Go's context.Context is carried as an
 * AbortSignal here — cancellation is the only thing that matters downstream.
 */
import { newEmbedder as newKeywordEmbedder } from "./keyword/keyword.js";
import { newEmbedder as newOllamaEmbedder } from "./ollama/ollama.js";

/**
 * Embedder converts text into a float32 vector. Components are numbers rounded
 * to float32 precision, matching Go's []float32.
 */
export interface Embedder {
  embed(signal: AbortSignal | undefined, text: string): Promise<number[]>;
}

/** EmbedderFunc adapts a plain function to the Embedder interface. */
export type EmbedderFunc = (signal: AbortSignal | undefined, text: string) => Promise<number[]>;

/** embedderFunc returns f itself as an Embedder (Go's EmbedderFunc method just calls f). */
export function embedderFunc(f: EmbedderFunc): Embedder {
  return { embed: f };
}

/**
 * Build constructs an Embedder from the given provider, model, and endpoint.
 * provider may be "ollama", "none", or "" / "keyword" for the default keyword
 * embedder. Returns null for "none" (ranking disabled).
 */
export function build(provider: string, model: string, endpoint: string): Embedder | null {
  switch (provider) {
    case "ollama":
      if (model === "") {
        model = "nomic-embed-text";
      }
      return newOllamaEmbedder(model, endpoint);
    case "none":
      return null;
    default:
      return newKeywordEmbedder();
  }
}
