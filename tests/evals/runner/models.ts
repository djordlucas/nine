// Ported from tests/evals/runner/models.go.
import { build as buildEmbedder, type Embedder } from "../../../src/embed/embedder.js";
import type { Provider } from "../../../src/llm/index.js";
import { newProvider as newOllamaProvider } from "../../../src/llm/ollama/ollama.js";
import { newProvider as newMlxProvider } from "../../../src/llm/mlx/mlx.js";
import type { Case } from "./case.js";

// ModelClass is the capability tier a model belongs to (docs/evals.md §6). It
// orders nano < small < medium < large, so a case's expected_pass_min_class can
// be compared against a model's class to decide whether a failure is fatal.
// (Go: type ModelClass int.)
export type ModelClass = number;

export const ClassNano: ModelClass = 0;
export const ClassSmall: ModelClass = 1;
export const ClassMedium: ModelClass = 2;
export const ClassLarge: ModelClass = 3;

const classNames: Record<number, string> = {
  [ClassNano]: "nano",
  [ClassSmall]: "small",
  [ClassMedium]: "medium",
  [ClassLarge]: "large",
};

// modelClassString is Go's ModelClass.String method (a named int type cannot
// carry methods in TS).
export function modelClassString(c: ModelClass): string {
  return classNames[c] ?? ""; // Go: a missing map key is ""
}

// parseClass parses a class name from a case's expected_pass_min_class. (Go: ParseClass.)
export function parseClass(s: string): ModelClass {
  switch (s) {
    case "nano":
      return ClassNano;
    case "small":
      return ClassSmall;
    case "medium":
      return ClassMedium;
    case "large":
      return ClassLarge;
  }
  throw new Error(`unknown model class ${JSON.stringify(s)}`);
}

// defaultClasses maps the example models from docs/evals.md §6 to their tier.
// A model that is not listed falls back to ClassOf's tag heuristic.
const defaultClasses: Record<string, ModelClass> = {
  "gemma4:e2b": ClassNano,
  "gemma4:e4b": ClassNano,
  "llama3.2:3b": ClassNano,
  "qwen3.5:9b": ClassSmall,
  "llama3.1:8b": ClassSmall,
  "gemma4:12b": ClassMedium,
};

// classOf returns a model's capability class: an explicit table entry, else the
// parameter count in the Ollama tag (`qwen3.5:32b` → 32B → large), else small.
//
// The tag heuristic exists because every model is now a local one, and its
// parameter count is the only capability signal an Ollama tag carries. It is
// deliberately coarse; a model whose tag lies about its tier (gemma's `e4b`
// effective-parameter tags punch below their number) gets a table entry, which
// always wins. (Go: ClassOf.)
export function classOf(model: string): ModelClass {
  const table = defaultClasses[model];
  if (table !== undefined) {
    return table;
  }
  const [b, ok] = paramsB(model);
  if (ok) {
    if (b < 4) return ClassNano;
    if (b < 10) return ClassSmall;
    if (b < 20) return ClassMedium;
    return ClassLarge;
  }
  return ClassSmall;
}

// paramsB extracts the parameter count in billions from an Ollama tag —
// "qwen3.5:32b" → 32, "gemma4:e2b" → 2 (the leading "e" marks effective
// parameters), "llama3.2:1.5b" → 1.5. It reports false for a tag that names no
// size, which is every model whose tier only a table entry can settle.
function paramsB(model: string): [b: number, ok: boolean] {
  const lower = model.toLowerCase();
  const idx = lower.indexOf(":"); // strings.Cut at the first ":"
  if (idx < 0) {
    return [0, false];
  }
  const tag = lower.slice(idx + 1);
  // A tag may carry a quantization suffix ("32b-instruct-q4_K_M"); the size is
  // the first hyphen-separated field.
  let size = tag.split("-")[0] ?? "";
  if (size.endsWith("b")) size = size.slice(0, -1); // TrimSuffix "b"
  if (size.startsWith("e")) size = size.slice(1); // TrimPrefix "e"
  const b = Number.parseFloat(size);
  if (Number.isNaN(b) || b <= 0) {
    return [0, false];
  }
  return [b, true];
}

// atoi mimics strconv.Atoi: the whole string must be a base-10 integer with an
// optional sign; anything else is an error (null here).
function atoi(s: string): number | null {
  if (!/^[+-]?\d+$/.test(s)) return null;
  const n = Number.parseInt(s, 10);
  return Number.isSafeInteger(n) ? n : null;
}

// providerFor constructs an llm.Provider for a model name. By default every
// model is an Ollama model reached at NINE_LLM_ENDPOINT (default
// localhost:11434), matching the Go runner. Set NINE_EVAL_PROVIDER=mlx to run
// the matrix against a local mlx_lm.server instead (NINE_LLM_ENDPOINT, default
// http://localhost:8000/v1) — mlx_lm.server has no per-request context window,
// so EvalNumCtx is not sent. Variance reduction (temperature 0, fixed seed) is
// left to the provider's defaults, which Ollama makes deterministic
// (docs/evals.md §5); N runs + a pass threshold absorb the residual variance.
// (Go: ProviderFor.)
export function providerFor(model: string): Provider {
  if (model === "") {
    throw new Error("empty model name");
  }
  const provider = (process.env.NINE_EVAL_PROVIDER ?? "ollama").toLowerCase();
  let endpoint = process.env.NINE_LLM_ENDPOINT ?? "";
  if (provider === "mlx") {
    if (endpoint === "") {
      endpoint = "http://localhost:8000/v1";
    }
    return newMlxProvider(model, endpoint, 0);
  }
  if (provider !== "ollama") {
    throw new Error(`NINE_EVAL_PROVIDER=${JSON.stringify(provider)}: want ollama or mlx`);
  }
  if (endpoint === "") {
    endpoint = "http://localhost:11434";
  }
  return newOllamaProvider(model, endpoint, evalNumCtx(), false, 0);
}

// DefaultEvalNumCtx is the Ollama context window live evals run with. A nine
// turn's prompt alone is ~7,000–8,000 tokens (system prompt, self-model and ~50
// tool schemas), and the window holds the reply too, so 8192 left a model a few
// hundred tokens to think and answer in, and Ollama cut the start of longer
// prompts. 16384 leaves room for a reply on a machine that cannot hold
// production's 32768; NINE_EVAL_NUM_CTX overrides it.
export const DefaultEvalNumCtx = 16384;

// evalNumCtx returns the live context window: NINE_EVAL_NUM_CTX, else the default. (Go: EvalNumCtx.)
export function evalNumCtx(): number {
  const v = atoi(process.env.NINE_EVAL_NUM_CTX ?? "");
  if (v !== null && v > 0) {
    return v;
  }
  return DefaultEvalNumCtx;
}

// EvalContextBudget is the context budget nine assembles a live turn within:
// the window, less the default reply cap, so nine trims history itself instead
// of Ollama silently truncating the prompt. (Go: EvalContextBudget.)
export function evalContextBudget(): number {
  return evalNumCtx() - 8192;
}

// evalEmbedder builds the embedder the live harness uses so semantic-memory and
// related-session/tool-ranking features are exercised as in production (else those
// tools are never even registered — RegisterMemoryTools gates them on a non-nil
// embedder). It defaults to Ollama's nomic-embed-text at NINE_LLM_ENDPOINT;
// override the model via NINE_EVAL_EMBED_MODEL, or disable entirely with
// NINE_EVAL_EMBED_MODEL=none (semantic cases then can't pass — useful when no
// embedding backend is reachable). (Go: EvalEmbedder; nil → null.)
export function evalEmbedder(): Embedder | null {
  let model = process.env.NINE_EVAL_EMBED_MODEL ?? "";
  if (model === "none") {
    return null;
  }
  if (model === "") {
    model = "nomic-embed-text";
  }
  let endpoint = process.env.NINE_LLM_ENDPOINT ?? "";
  if (endpoint === "") {
    endpoint = "http://localhost:11434";
  }
  return buildEmbedder("ollama", model, endpoint);
}

// applicableModels returns the models a case should run on: its models.include
// list intersected with the suite's requested models (or the full requested set
// when the case lists none). Order follows the requested set for stable grids.
// (Go: (*Case).ApplicableModels.)
export function applicableModels(c: Case, requested: string[]): string[] {
  const includeList = c.models?.include ?? [];
  if (includeList.length === 0) {
    return requested;
  }
  const include = new Set(includeList);
  return requested.filter((m) => include.has(m));
}
