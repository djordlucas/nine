/**
 * Port of lexical.go.
 */
import { sections, type Section } from "./docindex.js";

// BM25 parameters at their conventional defaults: k1 controls how fast term
// frequency saturates, b how strongly long documents are penalised for length.
const bm25K1 = 1.2;
const bm25B = 0.75;

/**
 * Lexical is a BM25 index over the bundled corpus, complementing the vector
 * index rather than replacing it.
 *
 * It exists because the default embedder is term frequency with no inverse
 * document frequency (internal/embed/keyword): every term counts the same, so
 * a long vocabulary-dense section — a compatibility matrix, a reference table —
 * matches any query drawn from its vocabulary and outranks the short section
 * actually about the subject. IDF is exactly the missing signal: it discounts
 * terms that appear everywhere ("agent", "tool", "session") and rewards the
 * ones that pick a document out of the corpus.
 *
 * The index is built from the embedded documents, so it needs no database, no
 * embedder, and no boot-time work — see lexicalIndex().
 */
export class Lexical {
  private addrs: string[] = [];
  private tf: Map<string, number>[] = [];
  private lens: number[] = [];
  private df: Map<string, number> = new Map();
  private avgdl = 0;
  private n = 0;

  private constructor() {}

  /** Internal constructor used by newLexical; not part of the public API. */
  static build(secs: Section[]): Lexical {
    const l = new Lexical();
    l.n = secs.length;
    let total = 0;
    for (const s of secs) {
      // The address is indexed alongside the prose: it is kebab-cased from the
      // document name and section heading, so it carries the section's subject
      // in exactly the terms a question tends to use.
      const terms = analyze(s.addr + " " + s.title + " " + (s.heading ?? "") + " " + s.body);
      const tf = new Map<string, number>();
      for (const t of terms) {
        tf.set(t, (tf.get(t) ?? 0) + 1);
      }
      for (const t of tf.keys()) {
        l.df.set(t, (l.df.get(t) ?? 0) + 1);
      }
      l.addrs.push(s.addr);
      l.tf.push(tf);
      l.lens.push(terms.length);
      total += terms.length;
    }
    if (l.n > 0) {
      l.avgdl = total / l.n;
    }
    return l;
  }

  /**
   * Rank scores every section against query and returns the addresses that
   * match at all, best first. Sections sharing no term with the query are
   * omitted rather than returned with a zero score, so callers can treat the
   * result as a candidate list. Returns null for an empty index (Go: a nil
   * or zero-size *Lexical).
   */
  rank(query: string): string[] | null {
    if (this.n === 0) {
      return null;
    }
    const terms = analyze(query);
    const scores = new Map<string, number>();
    for (let i = 0; i < this.addrs.length; i++) {
      let score = 0;
      const tf = this.tf[i]!;
      const len = this.lens[i]!;
      const addr = this.addrs[i]!;
      for (const t of terms) {
        const f = tf.get(t) ?? 0;
        if (f === 0) continue;
        const df = this.df.get(t) ?? 0;
        const idf = Math.log(1 + (this.n - df + 0.5) / (df + 0.5));
        score += (idf * f * (bm25K1 + 1)) / (f + bm25K1 * (1 - bm25B + bm25B * (len / this.avgdl)));
      }
      if (score > 0) {
        scores.set(addr, score);
      }
    }
    const ranked = [...scores.keys()];
    // Ties break on address so the ranking is deterministic across runs.
    ranked.sort((a, b) => {
      const sa = scores.get(a)!;
      const sb = scores.get(b)!;
      if (sa !== sb) return sa > sb ? -1 : 1;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    return ranked;
  }
}

// lexicalPromise plays the role of sync.Once: the first call builds the index,
// concurrent callers share that build, and the result (index or error) is
// cached for the life of the process — the corpus is embedded and immutable.
let lexicalPromise: Promise<[Lexical | null, Error | null]> | null = null;

/**
 * LexicalIndex returns the process-wide BM25 index, building it on first use.
 * The corpus is embedded in the binary and therefore immutable, so one build
 * serves the life of the process; a daemon that never searches never pays for
 * it. Returns [index, err]; both are cached, so repeat calls return the same
 * index (or the same error).
 */
export function lexicalIndex(): Promise<[Lexical | null, Error | null]> {
  if (!lexicalPromise) {
    lexicalPromise = (async (): Promise<[Lexical | null, Error | null]> => {
      try {
        return [newLexical(await sections()), null];
      } catch (err) {
        return [null, err as Error];
      }
    })();
  }
  return lexicalPromise;
}

/**
 * NewLexical builds a BM25 index over secs, for a corpus other than the
 * bundled docs: tool_search ranks a loop's tool catalog with it. Only Addr,
 * Title, Heading and Body are indexed.
 */
export function newLexical(secs: Section[]): Lexical {
  return Lexical.build(secs);
}

/**
 * analyze lowercases, splits on non-alphanumeric runs, and stems. No stop-word
 * list is needed: IDF already discounts terms that appear in most documents,
 * which is what a stop-word list approximates by hand.
 *
 * The split mirrors Go's unicode.IsLetter/IsDigit: Unicode letters (\p{L})
 * and decimal digits (\p{Nd}) are kept, everything else separates.
 */
function analyze(text: string): string[] {
  const fields = text
    .toLowerCase()
    .split(/[^\p{L}\p{Nd}]+/u)
    .filter((f) => f !== "");
  const out: string[] = [];
  for (const f of fields) {
    out.push(stem(f));
  }
  return out;
}

// stemSuffixes are stripped longest-first so "configurations" reduces the same
// way "configuration" does.
const stemSuffixes = [
  "ations", "ation", "tions", "tion", "ings", "ing",
  "ers", "ies", "ied", "es", "ed", "er", "al", "ly", "s",
];

/**
 * stem is a deliberately crude suffix stripper, not a linguistic stemmer. It
 * exists for one job: letting a question's wording reach a document's wording —
 * "how do I configure the database" should find "Configuration". Measured on
 * the bundled corpus it is worth several places of ranking accuracy; a real
 * stemmer would be a dependency for a fraction more.
 *
 * The length guard keeps it from mangling short words into collisions ("ties"
 * into "t", "goals" into "go"). Lengths are byte lengths, as in Go's len().
 */
function stem(word: string): string {
  for (const suf of stemSuffixes) {
    if (Buffer.byteLength(word, "utf8") > suf.length + 3 && word.endsWith(suf)) {
      word = word.slice(0, word.length - suf.length);
      break;
    }
  }
  // A trailing "e" is dropped last, because it is what keeps the base form
  // apart from the derived one after the suffix is gone: "configuration"
  // stems to "configur" but "configure" would stay whole, and the two would
  // never meet — which is precisely the query/document pair this is for.
  if (Buffer.byteLength(word, "utf8") > 4 && word.endsWith("e")) {
    word = word.slice(0, word.length - 1);
  }
  return word;
}

/**
 * FuseRRF merges ranked address lists by reciprocal rank fusion:
 * score(d) = Σ 1/(k + rank(d)) over the lists containing d.
 *
 * Fusing ranks rather than scores is what makes this safe. A cosine similarity
 * and a BM25 score have no common scale — BM25 is unbounded and shifts with
 * query length — so any weighted sum of the two would need normalisation that
 * is itself arbitrary. Ranks are directly comparable, and a document missing
 * from one list simply contributes nothing from it, which is the behaviour we
 * want when the two retrievers disagree about what is even a candidate.
 */
export function fuseRRF(k: number, ...lists: string[][]): string[] {
  const scores = new Map<string, number>();
  for (const list of lists) {
    for (let i = 0; i < list.length; i++) {
      const addr = list[i]!;
      scores.set(addr, (scores.get(addr) ?? 0) + 1 / (k + (i + 1)));
    }
  }
  const fused = [...scores.keys()];
  fused.sort((a, b) => {
    const sa = scores.get(a)!;
    const sb = scores.get(b)!;
    if (sa !== sb) return sa > sb ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return fused;
}

/**
 * RRFK is the rank-fusion constant. Lower values concentrate weight on the
 * very top of each input ranking; the conventional default is 60. Swept
 * against a labelled query set over the bundled corpus, 10 was the better
 * choice here — both retrievers are decent, so trusting their top few pays
 * off. That sweep was 30 queries, so treat this as a tuned default rather than
 * an optimum.
 */
export const RRFK = 10;
