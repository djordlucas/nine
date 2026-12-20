/**
 * Package keyword implements a zero-dependency text embedder using feature
 * hashing. Each term is projected into a fixed 512-dimensional space via
 * FNV-1a hashing, stop words are discarded, and the result is L2-normalised.
 * Cosine similarity over these vectors gives a reasonable keyword-overlap score
 * suitable for tool selection and semantic search when no embedding model is
 * available.
 */

const dims = 512;

/**
 * Embedder projects text into a fixed vector space using feature hashing.
 * It requires no external model or corpus and never returns an error.
 */
export class Embedder {
  async embed(_signal: AbortSignal | undefined, text: string): Promise<number[]> {
    const vec: number[] = new Array<number>(dims).fill(0);
    for (const term of tokenize(text)) {
      if (stopWords.has(term)) {
        continue;
      }
      const h = fnv1a32(term);
      const i = h % dims;
      vec[i] = Math.fround((vec[i] ?? 0) + 1.0); // float32 += 1.0
    }
    l2normalize(vec);
    return vec;
  }
}

/** newEmbedder (Go: New) returns an Embedder ready for use. */
export function newEmbedder(): Embedder {
  return new Embedder();
}

/**
 * fnv1a32 is Go's hash/fnv New32a over the UTF-8 bytes of s, returning Sum32().
 */
function fnv1a32(s: string): number {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(s, "utf8")) {
    h = Math.imul(h ^ b, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * tokenize lowercases text and splits on runs of characters that are neither
 * letters nor decimal digits — Go's strings.FieldsFunc with
 * !unicode.IsLetter(r) && !unicode.IsDigit(r). \p{L} is Unicode category L and
 * \p{Nd} the decimal digits, matching Go's unicode.IsLetter / unicode.IsDigit.
 */
function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{Nd}]+/u)
    .filter((s) => s.length > 0);
}

/**
 * l2normalize scales vec to unit L2 norm in float32 arithmetic (Math.fround
 * emulates Go's float32 ops); a zero vector stays exactly zero.
 */
function l2normalize(vec: number[]): void {
  let sum = 0;
  for (const v of vec) {
    sum += v * v;
  }
  if (sum === 0) {
    return;
  }
  const scale = Math.fround(1.0 / Math.sqrt(sum)); // float32(1.0 / math.Sqrt(sum))
  for (let i = 0; i < vec.length; i++) {
    vec[i] = Math.fround((vec[i] ?? 0) * scale); // float32 *=
  }
}

const stopWords: ReadonlySet<string> = new Set([
  "a", "an", "the", "and", "or", "but",
  "in", "on", "at", "to", "for", "of",
  "with", "by", "from", "is", "are", "was",
  "be", "been", "being", "have", "has", "had",
  "do", "does", "did", "will", "would", "could",
  "should", "may", "might", "can", "it", "its",
  "this", "that", "these", "those", "not", "no",
  "as", "if", "so", "up", "out", "any",
  "all", "each", "which", "when", "then",
]);
