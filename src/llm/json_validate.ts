/**
 * Package llm defines the provider-agnostic LLM interface and request queue.
 */

// isValidJSON checks if the input contains valid JSON.
// It returns null if valid, or an error describing the syntax problem.
export function isValidJSON(b: Uint8Array | string): Error | null {
  const text = typeof b === "string" ? b : new TextDecoder().decode(b);
  if (text.length === 0) {
    // Go returns &json.SyntaxError{} for empty input.
    return new Error("unexpected end of JSON input");
  }
  try {
    JSON.parse(text);
    return null;
  } catch (err) {
    return err as Error;
  }
}

// sanitizeRawMessage returns a valid raw JSON value, converting invalid JSON
// to undefined (Go nil) so it can be safely marshaled later. Empty input is
// also converted to undefined to avoid "unexpected end of JSON input" errors
// during marshaling.
//
// A string argument is raw JSON text (the Go json.RawMessage bytes); any other
// value is treated as an already-parsed JSON value and passed through when it
// serializes back to JSON.
export function sanitizeRawMessage(raw: unknown): unknown {
  if (raw === undefined) return undefined;
  if (typeof raw === "string") {
    if (raw.length === 0) return undefined;
    if (isValidJSON(raw) !== null) return undefined;
    return JSON.parse(raw);
  }
  if (raw === null) return null; // the JSON literal null is valid and stays on the wire
  try {
    if (JSON.stringify(raw) === undefined) return undefined;
  } catch {
    return undefined;
  }
  return raw;
}
