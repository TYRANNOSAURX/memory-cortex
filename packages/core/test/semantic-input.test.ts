import { describe, expect, it } from "vitest";

import { MAX_SEMANTIC_INPUT_BYTES, boundSemanticInput } from "../src/index.js";

describe("semantic embedding input boundary", () => {
  it("preserves short text and clips long text on a Unicode scalar boundary", () => {
    expect(boundSemanticInput("short memory")).toBe("short memory");

    const input = `${"a".repeat(MAX_SEMANTIC_INPUT_BYTES - 2)}😀tail`;
    const bounded = boundSemanticInput(input);

    expect(new TextEncoder().encode(bounded).byteLength).toBe(
      MAX_SEMANTIC_INPUT_BYTES - 2,
    );
    expect(bounded).toBe("a".repeat(MAX_SEMANTIC_INPUT_BYTES - 2));
    expect(bounded).not.toContain("\uFFFD");
    expect(input).toContain("😀tail");
  });

  it("rejects invalid byte limits", () => {
    expect(() => boundSemanticInput("memory", 0)).toThrow(
      "Semantic input byte limit is invalid",
    );
  });

  it("normalizes lone UTF-16 surrogates before provider transport", () => {
    expect(boundSemanticInput("before\uD800after")).toBe("before\uFFFDafter");
  });
});
