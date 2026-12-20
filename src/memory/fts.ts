// Ported from internal/memory/fts.go.
//
// ftsQuery is package-private in Go but called from files.go as well, so it is
// exported from this module for files.ts to import — the same reason
// journal_state.ts exports journalHook.

// ftsTerm is one positive search term and how it joins to the one before it.
interface ftsTerm {
  text: string;
  or: boolean; // joined with OR rather than AND
}

// rawTok is one whitespace- or quote-delimited token from the user's query.
interface rawTok {
  text: string;
  quoted: boolean;
}

// isSpace is Go's unicode.IsSpace: exactly the Unicode White_Space binary
// property ('\t'..' ', U+0085, U+00A0 and the Zs category).
function isSpace(r: string): boolean {
  return /\p{White_Space}/u.test(r);
}

// equalFold is Go's strings.EqualFold (Unicode simple case folding). Simple
// folding maps one rune to one rune, so a rune-wise comparison is exact;
// toLowerCase reproduces the simple fold for every rune that has one.
function equalFold(a: string, b: string): boolean {
  const ar = [...a];
  const br = [...b];
  if (ar.length !== br.length) return false;
  for (let i = 0; i < ar.length; i++) {
    if (ar[i]!.toLowerCase() !== br[i]!.toLowerCase()) return false;
  }
  return true;
}

// ftsQuery translates free-form user input into an FTS5 MATCH expression that
// cannot raise a syntax error.
//
// This is the compatibility shim for the single biggest behavioural difference
// between FTS5 and the Postgres full-text search it replaces: the old
// websearch_to_tsquery accepted literally any string, while FTS5's MATCH parser
// rejects a stray quote, an unbalanced paren, a trailing AND, a bare NEAR, a
// leading '*', or a column filter naming a column that does not exist. A model
// composing a search query produces all of those, and under Postgres they were
// simply impossible to hit.
//
// The rules mirror the old websearch behaviour:
//
//	bare words       AND-ed together
//	"quoted phrase"  kept as a single phrase
//	or / OR          joins the terms on either side with OR
//	-word            excluded
//
// Every term is emitted as a double-quoted FTS5 string literal, which makes its
// contents inert — inside a string literal FTS5 runs the tokenizer and treats
// the result as a phrase, so operators, punctuation, '*', ':', '^', parens and
// reserved words are all just text. That single decision closes the entire
// syntax-error class, rather than blacklisting characters one at a time.
//
// Returns "" when nothing searchable is left; the caller reports no results
// instead of running the query, because MATCH ” is itself a syntax error.
export function ftsQuery(raw: string): string {
  const [terms, negs] = parseWebSearch(raw);
  if (terms.length === 0) {
    // A query of pure negations has no meaning in websearch either, and FTS5's
    // NOT is binary — there would be nothing to subtract from.
    return "";
  }

  let b = "";
  for (let i = 0; i < terms.length; i++) {
    const t = terms[i]!;
    if (i > 0) {
      b += t.or ? " OR " : " AND ";
    }
    b += quoteFTS(t.text);
  }
  for (const n of negs) {
    b += " NOT " + quoteFTS(n);
  }
  return b;
}

// quoteFTS renders s as an FTS5 string literal. Doubling an embedded quote is
// the only escaping FTS5 string literals have.
//
// scanTokens consumes every quote as a phrase delimiter, so the terms reaching
// here never actually contain one — the doubling is what keeps quoteFTS safe on
// its own terms rather than only in combination with its current caller.
function quoteFTS(s: string): string {
  return `"` + s.replaceAll(`"`, `""`) + `"`;
}

// searchable reports whether s contains anything the tokenizer will index. A
// term of pure punctuation would produce the empty phrase "" — a syntax error —
// so it is dropped before it ever reaches the parser. Go's unicode.IsLetter is
// category L and unicode.IsDigit is category Nd.
function searchable(s: string): boolean {
  return /[\p{L}\p{Nd}]/u.test(s);
}

// scanTokens splits raw into quote- and whitespace-delimited tokens. An
// unterminated quote ends at end-of-input rather than being an error, which is
// the whole point: there is no input this can reject.
function scanTokens(raw: string): rawTok[] {
  const toks: rawTok[] = [];
  let cur = "";
  let inQ = false;
  let has = false;
  const emit = (quoted: boolean): void => {
    if (has || quoted) {
      toks.push({ text: cur, quoted });
    }
    cur = "";
    has = false;
  };
  for (const r of raw) {
    // for…of iterates code points, as Go's range over a string iterates runes.
    if (r === `"`) {
      emit(inQ);
      inQ = !inQ;
    } else if (!inQ && isSpace(r)) {
      emit(false);
    } else {
      cur += r;
      has = true;
    }
  }
  emit(inQ);
  return toks;
}

// parseWebSearch interprets scanned tokens as positive terms and exclusions.
function parseWebSearch(raw: string): [ftsTerm[], string[]] {
  const terms: ftsTerm[] = [];
  const negs: string[] = [];
  let nextOr = false;
  for (const t of scanTokens(raw)) {
    let text = t.text;

    // A bare `or` joins the terms around it and is not itself a term. A
    // quoted "or" is a search for the word, and a leading or trailing `or`
    // has nothing to join, so it is dropped.
    if (!t.quoted && equalFold(text, "or")) {
      if (terms.length > 0) {
        nextOr = true;
      }
      continue;
    }

    let negated = false;
    if (!t.quoted && text.startsWith("-")) {
      negated = true;
      text = text.replace(/^-+/, ""); // strings.TrimLeft(text, "-")
    }
    if (!searchable(text)) {
      continue;
    }
    if (negated) {
      negs.push(text);
      continue;
    }
    terms.push({ text, or: nextOr });
    nextOr = false;
  }
  return [terms, negs];
}
