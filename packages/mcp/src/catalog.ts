import type { JsonValue, McpToolName } from "@memory-cortex/contracts";

export interface McpToolDefinition {
  readonly name: McpToolName;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: JsonValue;
  readonly outputSchema: JsonValue;
  readonly annotations: JsonValue;
}

const stringId = { type: "string", minLength: 1, maxLength: 512 } as const;
const timestamp = { type: "string", format: "date-time" } as const;
const confidence = { type: "number", minimum: 0, maximum: 1 } as const;
const strictObject = (
  properties: Readonly<Record<string, JsonValue>>,
  required: readonly string[] = [],
): JsonValue => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const filters = strictObject({
  entityIds: { type: "array", items: stringId },
  sourceKinds: { type: "array", items: stringId },
  authorities: {
    type: "array",
    items: {
      type: "string",
      enum: ["interactive", "session-miner", "connector", "admin"],
    },
  },
  metadata: { type: "object", additionalProperties: true },
});
const searchInput = strictObject(
  {
    query: { type: "string", minLength: 1 },
    limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    filters,
    includeProvenance: { type: "boolean", default: true },
  },
  ["query"],
);
const factValue = strictObject(
  {
    type: { type: "string", enum: ["string", "number", "boolean", "json"] },
    value: {},
  },
  ["type", "value"],
);
const assertFactInput = strictObject(
  {
    entityId: stringId,
    path: { type: "string", minLength: 1 },
    attribute: { type: "string", minLength: 1 },
    value: factValue,
    confidence,
    validAt: timestamp,
  },
  ["entityId", "path", "attribute", "value"],
);
const outputSchema = (tool: McpToolName): JsonValue =>
  strictObject(
    {
      protocolVersion: { type: "integer", const: 1 },
      tool: { type: "string", const: tool },
      ok: { type: "boolean" },
      data: {},
      error: strictObject(
        {
          protocolVersion: { type: "integer", const: 1 },
          code: {
            type: "string",
            enum: [
              "invalid_request",
              "unauthenticated",
              "forbidden",
              "not_found",
              "conflict",
              "stale_precondition",
              "rate_limited",
              "temporarily_unavailable",
              "quarantined",
              "internal",
            ],
          },
          message: { type: "string", minLength: 1 },
          retryable: { type: "boolean" },
          retryAfterMs: { type: "integer", minimum: 0 },
        },
        ["protocolVersion", "code", "message", "retryable"],
      ),
    },
    ["protocolVersion", "tool", "ok"],
  );

function freezeJson(value: JsonValue): JsonValue {
  const pending: object[] = [];
  if (typeof value === "object" && value !== null) pending.push(value);
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) continue;
    for (const nested of Object.values(current)) {
      if (typeof nested === "object" && nested !== null) pending.push(nested);
    }
    Object.freeze(current);
  }
  return value;
}

function definition(
  name: McpToolName,
  title: string,
  description: string,
  inputSchema: JsonValue,
  readOnly: boolean,
): McpToolDefinition {
  return Object.freeze({
    name,
    title,
    description,
    inputSchema: freezeJson(inputSchema),
    outputSchema: freezeJson(outputSchema(name)),
    annotations: freezeJson({
      title,
      readOnlyHint: readOnly,
      destructiveHint: name === "memory.retract",
      idempotentHint: readOnly,
      openWorldHint: false,
    }),
  });
}

/** Deterministic order is part of the cursor contract for one engine session. */
export const MCP_TOOLS: readonly McpToolDefinition[] = Object.freeze([
  definition(
    "memory.get",
    "Get memory",
    "Get one fact by its opaque fact ID.",
    strictObject({ factId: stringId }, ["factId"]),
    true,
  ),
  definition(
    "memory.search",
    "Search memories",
    "Search durable memory with exact and semantic results kept separate.",
    searchInput,
    true,
  ),
  definition(
    "memory.remember",
    "Remember text",
    "Store an interactive string fact with host-authored provenance.",
    strictObject(
      {
        entityId: stringId,
        path: { type: "string", minLength: 1 },
        attribute: { type: "string", minLength: 1 },
        content: { type: "string", minLength: 1 },
        confidence,
        validAt: timestamp,
      },
      ["entityId", "path", "attribute", "content"],
    ),
    false,
  ),
  definition(
    "memory.update",
    "Update memory",
    "Supersede a current fact while preserving its logical identity.",
    strictObject(
      { factId: stringId, value: factValue, confidence, validAt: timestamp },
      ["factId", "value"],
    ),
    false,
  ),
  definition(
    "memory.assert_fact",
    "Assert fact",
    "Store a typed interactive fact with host-authored provenance.",
    assertFactInput,
    false,
  ),
  definition(
    "memory.retract",
    "Retract memory",
    "Append a tombstone for one current fact.",
    strictObject(
      { factId: stringId, reason: { type: "string", minLength: 1 } },
      ["factId", "reason"],
    ),
    false,
  ),
  definition(
    "memory.provenance",
    "Get provenance",
    "Get bounded lineage for one fact.",
    strictObject({ factId: stringId }, ["factId"]),
    true,
  ),
  definition(
    "memory.pending",
    "List pending memories",
    "List current lower-authority facts awaiting review.",
    strictObject({
      cursor: { type: "string", minLength: 1 },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    }),
    true,
  ),
  definition(
    "memory.promote",
    "Promote memory",
    "Promote a current lower-authority fact after interactive review.",
    strictObject({ factId: stringId }, ["factId"]),
    false,
  ),
  definition(
    "memory.health",
    "Memory health",
    "Return a sanitized evidence-based health report.",
    strictObject({}),
    true,
  ),
  definition(
    "search.search",
    "Search sources",
    "Search indexed sources with exact and semantic results kept separate.",
    searchInput,
    true,
  ),
  definition(
    "search.open",
    "Open source",
    "Open an authoritative current search document.",
    strictObject({ documentId: stringId }, ["documentId"]),
    true,
  ),
  definition(
    "search.similar",
    "Find similar sources",
    "Return vector-only similarity results validated against current source state.",
    searchInput,
    true,
  ),
  definition(
    "search.index_status",
    "Search index status",
    "Return sanitized source-of-truth lexical and vector index status.",
    strictObject({}),
    true,
  ),
]);
