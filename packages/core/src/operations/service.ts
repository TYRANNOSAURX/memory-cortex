import {
  ContractError,
  HealthReportSchema,
  SearchIndexStatusSchema,
  assertSpaceContext,
  type HealthProvider,
  type HealthReport,
  type SearchIndexStatus,
  type SearchIndexStatusProvider,
  type SpaceContext,
} from "@memory-cortex/contracts";

function requireOperationalRead(space: SpaceContext): void {
  if (
    space.capabilities.has("operations:read") ||
    space.capabilities.has("operations:admin")
  ) {
    return;
  }
  throw new ContractError({
    protocolVersion: 1,
    code: "forbidden",
    message: "Operations read capability is required",
    retryable: false,
  });
}

export class HealthService {
  readonly #space: SpaceContext;
  readonly #provider: HealthProvider;

  constructor(space: SpaceContext, provider: HealthProvider) {
    assertSpaceContext(space);
    this.#space = space;
    this.#provider = provider;
  }

  isBoundTo(space: SpaceContext): boolean {
    assertSpaceContext(space);
    return this.#space === space;
  }

  async health(): Promise<HealthReport> {
    requireOperationalRead(this.#space);
    return HealthReportSchema.parse(await this.#provider.health(this.#space));
  }
}

export class SearchIndexStatusService {
  readonly #space: SpaceContext;
  readonly #provider: SearchIndexStatusProvider;

  constructor(space: SpaceContext, provider: SearchIndexStatusProvider) {
    assertSpaceContext(space);
    this.#space = space;
    this.#provider = provider;
  }

  isBoundTo(space: SpaceContext): boolean {
    assertSpaceContext(space);
    return this.#space === space;
  }

  async indexStatus(): Promise<SearchIndexStatus> {
    requireOperationalRead(this.#space);
    return SearchIndexStatusSchema.parse(
      await this.#provider.indexStatus(this.#space),
    );
  }
}
