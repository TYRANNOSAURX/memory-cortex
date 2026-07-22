/**
 * Candidate-only schema sent to `codex exec --output-schema`. Trusted model
 * identity, provenance, warnings, authority, and space never cross this model
 * output boundary.
 */
export function buildExtractionJsonSchema(
  maxFacts: number,
): Readonly<Record<string, unknown>> {
  const stringFactValue = {
    type: "object",
    additionalProperties: false,
    properties: {
      type: { type: "string", const: "string" },
      value: { type: "string" },
    },
    required: ["type", "value"],
  };
  const numberFactValue = {
    type: "object",
    additionalProperties: false,
    properties: {
      type: { type: "string", const: "number" },
      value: { type: "number" },
    },
    required: ["type", "value"],
  };
  const booleanFactValue = {
    type: "object",
    additionalProperties: false,
    properties: {
      type: { type: "string", const: "boolean" },
      value: { type: "boolean" },
    },
    required: ["type", "value"],
  };
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    additionalProperties: false,
    properties: {
      facts: {
        type: "array",
        maxItems: maxFacts,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            fact: {
              type: "object",
              additionalProperties: false,
              properties: {
                entityId: { type: "string", minLength: 1, maxLength: 512 },
                path: { type: "string", minLength: 1, maxLength: 1_024 },
                attribute: { type: "string", minLength: 1, maxLength: 512 },
                value: {
                  anyOf: [stringFactValue, numberFactValue, booleanFactValue],
                },
              },
              required: ["entityId", "path", "attribute", "value"],
            },
            confidence: { type: "number", minimum: 0, maximum: 1 },
            evidence: { type: "string", minLength: 1, maxLength: 8_192 },
          },
          required: ["fact", "confidence", "evidence"],
        },
      },
    },
    required: ["facts"],
  };
}
