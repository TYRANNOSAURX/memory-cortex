import {
  ContractError,
  McpToolOutcomeSchema,
  McpToolRequestSchema,
  assertSpaceContext,
  type JsonValue,
  type CortexError,
  type Hasher,
  type McpToolName,
  type McpToolOutcome,
  type Provenance,
  type SpaceContext,
} from "@memory-cortex/contracts";
import {
  HealthService,
  LedgerApplicationService,
  MemoryQueryService,
  SearchIndexStatusService,
  SearchService,
} from "@memory-cortex/core";

import { assertTrustedInvocationContext } from "./invocation.js";
import { isBoundedJson } from "./bounds.js";
import type { McpCallToolResult, TrustedInvocationContext } from "./types.js";

export interface McpToolHostDependencies {
  readonly space: SpaceContext;
  readonly hasher: Pick<Hasher, "digestJson">;
  readonly ledger: Pick<
    LedgerApplicationService,
    | "getFact"
    | "assertFact"
    | "supersedeFact"
    | "retractFact"
    | "getProvenance"
    | "promoteFact"
    | "isBoundTo"
  >;
  readonly memoryQueries: Pick<MemoryQueryService, "pending" | "isBoundTo">;
  readonly search: Pick<SearchService, "search" | "open" | "similar">;
  readonly health: Pick<HealthService, "health" | "isBoundTo">;
  readonly indexStatus: Pick<
    SearchIndexStatusService,
    "indexStatus" | "isBoundTo"
  >;
}

function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

const SAFE_ERROR_MESSAGES: Readonly<Record<CortexError["code"], string>> = {
  invalid_request: "The request is invalid",
  unauthenticated: "Authentication is required",
  forbidden: "The operation is not permitted",
  not_found: "The requested resource is unavailable",
  conflict: "The request conflicts with current state",
  stale_precondition: "The request used stale state",
  rate_limited: "The operation is rate limited",
  temporarily_unavailable: "The authoritative service is unavailable",
  quarantined: "The input was quarantined",
  internal: "Tool execution failed",
};

function safeError(error: CortexError): CortexError {
  return {
    protocolVersion: 1,
    code: error.code,
    message: SAFE_ERROR_MESSAGES[error.code],
    retryable: error.retryable,
    ...(error.retryAfterMs === undefined
      ? {}
      : { retryAfterMs: error.retryAfterMs }),
  };
}

export class McpToolHost {
  readonly #space: SpaceContext;
  readonly #hasher: McpToolHostDependencies["hasher"];
  readonly #ledger: McpToolHostDependencies["ledger"];
  readonly #memoryQueries: McpToolHostDependencies["memoryQueries"];
  readonly #search: McpToolHostDependencies["search"];
  readonly #health: McpToolHostDependencies["health"];
  readonly #indexStatus: McpToolHostDependencies["indexStatus"];

  constructor(dependencies: McpToolHostDependencies) {
    assertSpaceContext(dependencies.space);
    if (
      !dependencies.ledger.isBoundTo(dependencies.space) ||
      !dependencies.memoryQueries.isBoundTo(dependencies.space) ||
      !dependencies.health.isBoundTo(dependencies.space) ||
      !dependencies.indexStatus.isBoundTo(dependencies.space)
    ) {
      throw new TypeError(
        "All bound MCP services must use the same ambient SpaceContext",
      );
    }
    this.#space = dependencies.space;
    this.#hasher = dependencies.hasher;
    this.#ledger = dependencies.ledger;
    this.#memoryQueries = dependencies.memoryQueries;
    this.#search = dependencies.search;
    this.#health = dependencies.health;
    this.#indexStatus = dependencies.indexStatus;
  }

  async call(
    name: McpToolName,
    args: unknown,
    invocation: TrustedInvocationContext,
  ): Promise<McpCallToolResult> {
    try {
      assertTrustedInvocationContext(invocation);
      if (!isBoundedJson(args ?? {})) {
        return this.#failure(
          name,
          "invalid_request",
          "Tool arguments are invalid",
          false,
        );
      }
      const parsed = McpToolRequestSchema.safeParse({
        tool: name,
        arguments: args ?? {},
      });
      if (!parsed.success) {
        return this.#failure(
          name,
          "invalid_request",
          "Tool arguments are invalid",
          false,
        );
      }
      const invocationHash = await this.#hasher.digestJson(
        {
          domain: "memory-cortex:mcp-invocation:v1",
          invocationId: invocation.invocationId,
        },
        "sha-256",
      );
      const provenance: Provenance = {
        kind: ambientProvenanceKind(this.#space),
        sourceId: `mcp:${invocationHash}`,
        observedAt: invocation.observedAt,
      };
      let data: JsonValue;
      switch (parsed.data.tool) {
        case "memory.get":
          data = json({
            fact: await this.#ledger.getFact(parsed.data.arguments.factId),
          });
          break;
        case "memory.search":
        case "search.search":
          data = json(
            await this.#search.search(this.#space, {
              protocolVersion: 1,
              ...parsed.data.arguments,
            }),
          );
          break;
        case "memory.remember": {
          const { content, ...fact } = parsed.data.arguments;
          data = json(
            await this.#ledger.assertFact(
              { ...fact, value: { type: "string", value: content } },
              provenance,
            ),
          );
          break;
        }
        case "memory.update": {
          const current = await this.#ledger.getFact(
            parsed.data.arguments.factId,
          );
          if (current === null || current.tombstone || current.value === null) {
            throw new ContractError({
              protocolVersion: 1,
              code: "not_found",
              message: "The current fact is unavailable",
              retryable: false,
            });
          }
          data = json(
            await this.#ledger.supersedeFact(
              current.factId,
              {
                entityId: current.entityId,
                path: current.path,
                attribute: current.attribute,
                value: parsed.data.arguments.value,
                confidence:
                  parsed.data.arguments.confidence ?? current.confidence,
                ...(parsed.data.arguments.validAt === undefined
                  ? current.validAt === undefined
                    ? {}
                    : { validAt: current.validAt }
                  : { validAt: parsed.data.arguments.validAt }),
              },
              provenance,
            ),
          );
          break;
        }
        case "memory.assert_fact":
          data = json(
            await this.#ledger.assertFact(parsed.data.arguments, provenance),
          );
          break;
        case "memory.retract":
          data = json(
            await this.#ledger.retractFact(
              parsed.data.arguments.factId,
              parsed.data.arguments.reason,
              provenance,
            ),
          );
          break;
        case "memory.provenance":
          data = json({
            trail: await this.#ledger.getProvenance(
              parsed.data.arguments.factId,
            ),
          });
          break;
        case "memory.pending":
          data = json(await this.#memoryQueries.pending(parsed.data.arguments));
          break;
        case "memory.promote":
          data = json(
            await this.#ledger.promoteFact(parsed.data.arguments.factId),
          );
          break;
        case "memory.health":
          data = json(await this.#health.health());
          break;
        case "search.open":
          data = json({
            document: await this.#search.open(
              this.#space,
              parsed.data.arguments,
            ),
          });
          break;
        case "search.similar":
          data = json(
            await this.#search.similar(this.#space, parsed.data.arguments),
          );
          break;
        case "search.index_status":
          data = json(await this.#indexStatus.indexStatus());
          break;
      }
      return this.#result({ protocolVersion: 1, tool: name, ok: true, data });
    } catch (caught) {
      if (caught instanceof ContractError) {
        return this.#result({
          protocolVersion: 1,
          tool: name,
          ok: false,
          error: safeError(caught.error),
        });
      }
      return this.#failure(name, "internal", "Tool execution failed", false);
    }
  }

  #failure(
    tool: McpToolName,
    code: "invalid_request" | "internal",
    message: string,
    retryable: boolean,
  ): McpCallToolResult {
    return this.#result({
      protocolVersion: 1,
      tool,
      ok: false,
      error: { protocolVersion: 1, code, message, retryable },
    });
  }

  #result(outcome: McpToolOutcome): McpCallToolResult {
    const checked = McpToolOutcomeSchema.parse(outcome);
    return {
      content: [{ type: "text", text: JSON.stringify(checked) }],
      structuredContent: checked,
      ...(checked.ok ? {} : { isError: true }),
    };
  }
}

function ambientProvenanceKind(
  space: SpaceContext,
): "connector" | "interactive" | "session" {
  if (space.authority === "session-miner") return "session";
  if (space.authority === "connector") return "connector";
  // Administrative principals cannot assert content; the ledger rejects them
  // from ambient authority before inspecting provenance. Interactive is the
  // only non-elevating placeholder admitted by the provenance schema.
  return "interactive";
}
