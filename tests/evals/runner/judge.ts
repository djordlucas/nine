// Ported from tests/evals/runner/judge.go.
//
// LLM-as-judge (docs/evals.md §7). Used only for open-ended answers where
// side-effect/trajectory/regex checks can't apply, and kept a minority of cases.
// The judge must be a stronger, different model than the one under test; it is
// asked for a structured {score, reason} against an explicit rubric and passes
// when score >= the case's pass_score.
import type { Provider } from "../../../src/llm/index.js";
import type { JudgeFunc } from "./assert.js";
import type { Case } from "./case.js";

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// newJudge returns a JudgeFunc that scores an answer with a fresh provider built
// per case from the case's judge model. providerFor lets tests inject a scripted
// judge; pass providerFor for live use. (Go: NewJudge.)
export function newJudge(providerFor: (model: string) => Provider): JudgeFunc {
  return async (c: Case, answer: string): Promise<[pass: boolean, detail: string, err: Error | null]> => {
    const j = c.expect?.answer?.judge;
    if (!j) {
      return [true, "", null]; // no judge declared
    }
    let provider: Provider;
    try {
      provider = providerFor(j.model ?? ""); // Go zero value ""
    } catch (err) {
      return [false, "", new Error(`judge provider: ${errMessage(err)}`)];
    }
    let score: number, reason: string;
    try {
      [score, reason] = await scoreAnswer(undefined, provider, j.rubric ?? "", answer);
    } catch (err) {
      return [false, "", err instanceof Error ? err : new Error(errMessage(err))];
    }
    const passScore = j.pass_score ?? 0; // Go zero value 0
    if (score < passScore) {
      return [false, `score ${score.toFixed(2)} < ${passScore.toFixed(2)}: ${reason}`, null];
    }
    return [true, `score ${score.toFixed(2)}: ${reason}`, null];
  };
}

const judgeSystem = `You are a strict evaluator. Given a rubric and a candidate answer, decide how well the answer satisfies the rubric. Respond with ONLY a JSON object of the form {\"score\": <0.0-1.0>, \"reason\": \"<short justification>\"}. Do not include any other text.`;

// scoreAnswer asks provider to grade answer against rubric and parses the
// structured {score, reason} verdict. Go's context.Background() is undefined
// here (a signal that never aborts).
async function scoreAnswer(
  signal: AbortSignal | undefined,
  provider: Provider,
  rubric: string,
  answer: string,
): Promise<[score: number, reason: string]> {
  const prompt = `Rubric:\n${rubric}\n\nCandidate answer:\n${answer}\n\nReturn the JSON verdict now.`;
  let resp;
  try {
    resp = await provider.complete(signal, {
      system: judgeSystem,
      messages: [{ Role: "user", Text: prompt, ToolCalls: null, ToolResults: null }],
      maxTokens: 512,
    });
  } catch (err) {
    throw new Error(`judge complete: ${errMessage(err)}`);
  }
  return parseVerdict(resp.text);
}

// verdictJSON matches the first {...} object in the model's reply, tolerating
// stray prose around it (weaker judges wrap the JSON in text). Go's (?s)\{.*\}
// is greedy — it spans to the LAST closing brace — so the JS equivalent uses
// [\s\S]* (greedy) rather than a lazy match.
const verdictJSON = /\{[\s\S]*\}/;

function parseVerdict(text: string): [score: number, reason: string] {
  const m = verdictJSON.exec(text)?.[0];
  if (!m) {
    throw new Error(`judge returned no JSON: ${JSON.stringify(text.trim())}`);
  }
  let v: { score?: unknown; reason?: unknown };
  try {
    v = JSON.parse(m) as { score?: unknown; reason?: unknown };
  } catch (err) {
    throw new Error(`judge JSON ${JSON.stringify(m)}: ${errMessage(err)}`);
  }
  // Go's json.Unmarshal leaves fields at their zero value when absent (or null);
  // a non-numeric score would be an unmarshal error in Go — approximate by
  // treating only actual numbers as scores.
  const score = typeof v.score === "number" ? v.score : 0;
  const reason = typeof v.reason === "string" ? v.reason : "";
  return [score, reason];
}
