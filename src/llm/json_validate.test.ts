import { describe, expect, it } from "vitest";
import { isValidJSON, sanitizeRawMessage } from "./json_validate.js";

describe("sanitizeRawMessage", () => {
  it.each([
    { name: "valid JSON object", input: '{"key":"value"}', expected: { key: "value" } },
    { name: "valid JSON array", input: "[1,2,3]", expected: [1, 2, 3] },
    { name: "valid JSON string", input: '"hello"', expected: "hello" },
    { name: "valid JSON number", input: "42", expected: 42 },
    { name: "valid JSON boolean", input: "true", expected: true },
    { name: "valid JSON null", input: "null", expected: null },
    { name: "valid empty object", input: "{}", expected: {} },
    { name: "valid empty array", input: "[]", expected: [] },
    { name: "empty slice", input: "", expected: undefined },
    { name: "nil", input: undefined, expected: undefined },
    { name: "partial JSON - missing closing brace", input: '{"key":', expected: undefined },
    { name: "partial JSON - missing value", input: '{"key":"value"', expected: undefined },
    { name: "malformed JSON - invalid token", input: "{malformed", expected: undefined },
    { name: "malformed JSON - unexpected end", input: '{"a":"b",', expected: undefined },
    { name: "invalid JSON - bare word", input: "hello", expected: undefined },
    { name: "whitespace only", input: "   ", expected: undefined },
  ])("$name", ({ input, expected }) => {
    expect(sanitizeRawMessage(input)).toEqual(expected);
  });

  it("produces marshalable values", () => {
    for (const input of ['{"key":"value"}', "", '{"partial":', "{malformed", undefined]) {
      const sanitized = sanitizeRawMessage(input);
      expect(() => JSON.stringify({ name: "test_tool", input: sanitized })).not.toThrow();
    }
  });
});

describe("isValidJSON", () => {
  it.each([
    { name: "valid JSON", input: '{"key":"value"}', wantErr: false },
    { name: "empty", input: "", wantErr: true },
    { name: "partial JSON", input: '{"key":', wantErr: true },
    { name: "malformed JSON", input: "{malformed", wantErr: true },
    { name: "valid empty object", input: "{}", wantErr: false },
    { name: "valid array", input: "[]", wantErr: false },
    { name: "valid string", input: '"hello"', wantErr: false },
    { name: "valid number", input: "42", wantErr: false },
    { name: "valid boolean", input: "true", wantErr: false },
    { name: "valid null", input: "null", wantErr: false },
    { name: "invalid - bare word", input: "hello", wantErr: true },
    { name: "whitespace", input: "   ", wantErr: true },
  ])("$name", ({ input, wantErr }) => {
    expect((isValidJSON(input) !== null) === true).toBe(wantErr);
  });
});
