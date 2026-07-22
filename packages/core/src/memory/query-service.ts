import {
  ContractError,
  PendingFactsPageSchema,
  PendingFactsRequestSchema,
  assertSpaceContext,
  type FactQueryStore,
  type PendingFactsPage,
  type PendingFactsRequest,
  type SpaceContext,
} from "@memory-cortex/contracts";

export class MemoryQueryService {
  readonly #space: SpaceContext;
  readonly #facts: FactQueryStore;

  constructor(space: SpaceContext, facts: FactQueryStore) {
    assertSpaceContext(space);
    this.#space = space;
    this.#facts = facts;
  }

  isBoundTo(space: SpaceContext): boolean {
    assertSpaceContext(space);
    return this.#space === space;
  }

  async pending(input: PendingFactsRequest): Promise<PendingFactsPage> {
    if (!this.#space.capabilities.has("memory:read")) {
      throw new ContractError({
        protocolVersion: 1,
        code: "forbidden",
        message: "Memory read capability is required",
        retryable: false,
      });
    }
    const request = PendingFactsRequestSchema.parse(input);
    const result = PendingFactsPageSchema.parse(
      await this.#facts.listPending(this.#space, request),
    );
    if (
      result.facts.some(
        (fact) =>
          fact.authority === "interactive" ||
          fact.tombstone ||
          fact.value === null,
      )
    ) {
      throw new TypeError("FactQueryStore returned a non-pending fact");
    }
    return result;
  }
}
