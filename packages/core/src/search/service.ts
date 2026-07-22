import {
  ContractError,
  OpenRequestSchema,
  SearchRequestSchema,
  SimilarRequestSchema,
  assertSpaceContext,
  type Embedder,
  type ExactHit,
  type JsonValue,
  type LexicalHit,
  type LexicalStore,
  type OpenRequest,
  type SearchDocument,
  type SearchFilters,
  type SearchRequest,
  type SearchResult,
  type SimilarRequest,
  type SimilarResult,
  type SemanticHit,
  type SpaceContext,
  type VectorHit,
  type VectorIndexState,
  type VectorStore,
} from "@memory-cortex/contracts";
import type {
  SearchDocumentRecord,
  SearchDocumentRepository,
} from "./types.js";
import { boundSemanticInput } from "../semantic-input.js";

const MAX_LEXICAL_BACKEND_CANDIDATES = 100;
// Vectorize queries that return all metadata have a hard topK ceiling of 50.
// Keep the portable semantic request within that provider limit while allowing
// the lexical backend to retain its larger candidate window.
const MAX_SEMANTIC_BACKEND_CANDIDATES = 50;
const CANDIDATE_MULTIPLIER = 3;

function requireMemoryRead(space: SpaceContext): void {
  if (!space.capabilities.has("memory:read")) {
    throw new ContractError({
      protocolVersion: 1,
      code: "forbidden",
      message: "memory:read capability is required",
      retryable: false,
    });
  }
}

export interface SearchServiceDependencies {
  readonly lexicalStore: LexicalStore;
  readonly vectorStore: VectorStore;
  readonly embedder: Embedder;
  readonly documents: SearchDocumentRepository;
}

interface BackendResults {
  readonly lexical: readonly LexicalHit[];
  readonly semantic: readonly VectorHit[];
  readonly vectorState: VectorIndexState | null;
  readonly partial: boolean;
  readonly warnings: readonly string[];
}

interface SemanticBackendResult {
  readonly hits: readonly VectorHit[];
  readonly state: VectorIndexState | null;
  readonly partial: boolean;
  readonly warnings: readonly string[];
}

function candidateLimit(limit: number, maximum: number): number {
  return Math.min(limit * CANDIDATE_MULTIPLIER, maximum);
}

function filtersAsMetadata(
  filters: SearchFilters | undefined,
): Readonly<Record<string, JsonValue>> | undefined {
  return filters?.metadata;
}

function isJsonArray(value: JsonValue): value is readonly JsonValue[] {
  return Array.isArray(value);
}

function jsonEqual(left: JsonValue, right: JsonValue): boolean {
  if (left === right) return true;
  if (isJsonArray(left) || isJsonArray(right)) {
    if (!isJsonArray(left) || !isJsonArray(right)) return false;
    return (
      left.length === right.length &&
      left.every((value, index) => {
        const other = right[index];
        return other !== undefined && jsonEqual(value, other);
      })
    );
  }
  if (
    typeof left !== "object" ||
    left === null ||
    typeof right !== "object" ||
    right === null
  ) {
    return false;
  }
  const leftEntries = Object.entries(left);
  const rightEntries = Object.entries(right);
  if (leftEntries.length !== rightEntries.length) return false;
  return leftEntries.every(([key, value]) => {
    const other = right[key];
    return other !== undefined && jsonEqual(value, other);
  });
}

function matchesFilters(
  record: SearchDocumentRecord,
  filters: SearchFilters | undefined,
): boolean {
  if (filters === undefined) return true;
  const { document } = record;
  if (
    filters.entityIds !== undefined &&
    (document.entityId === undefined ||
      !filters.entityIds.includes(document.entityId))
  ) {
    return false;
  }
  if (
    filters.sourceKinds !== undefined &&
    !filters.sourceKinds.includes(document.sourceKind)
  ) {
    return false;
  }
  if (
    filters.authorities !== undefined &&
    !filters.authorities.includes(record.authority)
  ) {
    return false;
  }
  if (filters.metadata !== undefined) {
    for (const [key, value] of Object.entries(filters.metadata)) {
      const actual = document.metadata[key];
      if (actual === undefined || !jsonEqual(actual, value)) return false;
    }
  }
  return true;
}

function uniqueIds(
  lexical: readonly LexicalHit[],
  semantic: readonly VectorHit[],
): readonly string[] {
  return [
    ...new Set([
      ...lexical.map(({ id }) => id),
      ...semantic.map(({ id }) => id),
    ]),
  ];
}

function mapRecords(
  records: readonly SearchDocumentRecord[],
  requestedIds: ReadonlySet<string>,
): ReadonlyMap<string, SearchDocumentRecord> {
  const mapped = new Map<string, SearchDocumentRecord>();
  for (const record of records) {
    const id = record.document.documentId;
    if (requestedIds.has(id) && !mapped.has(id)) mapped.set(id, record);
  }
  return mapped;
}

function resultDocument(
  document: SearchDocument,
  includeProvenance: boolean,
): SearchDocument {
  return includeProvenance ? document : { ...document, provenance: [] };
}

function exactHits(
  hits: readonly LexicalHit[],
  records: ReadonlyMap<string, SearchDocumentRecord>,
  filters: SearchFilters | undefined,
  limit: number,
  includeProvenance: boolean,
  warnings: Set<string>,
): readonly ExactHit[] {
  const result: ExactHit[] = [];
  for (const hit of hits) {
    const record = records.get(hit.id);
    if (record === undefined || !record.current) {
      warnings.add("exact_stale_or_missing_document_omitted");
      continue;
    }
    if (!matchesFilters(record, filters)) continue;
    result.push({
      kind: "exact",
      document: resultDocument(record.document, includeProvenance),
      rank: hit.rank,
      lexicalScore: hit.score,
      matchedTerms: hit.matchedTerms,
    });
    if (result.length >= limit) break;
  }
  return result;
}

function semanticHits(
  hits: readonly VectorHit[],
  state: VectorIndexState | null,
  records: ReadonlyMap<string, SearchDocumentRecord>,
  filters: SearchFilters | undefined,
  limit: number,
  includeProvenance: boolean,
  warnings: Set<string>,
): readonly SemanticHit[] {
  if (state === null) return [];
  const result: SemanticHit[] = [];
  for (const [index, hit] of hits.entries()) {
    if (hit.model !== state.model) {
      warnings.add("semantic_hit_model_mismatch_omitted");
      continue;
    }
    if (hit.generation !== state.generation) {
      warnings.add("semantic_stale_generation_omitted");
      continue;
    }
    const record = records.get(hit.id);
    if (
      record === undefined ||
      !record.current ||
      record.generation !== hit.generation
    ) {
      warnings.add("semantic_stale_or_missing_document_omitted");
      continue;
    }
    if (!matchesFilters(record, filters)) continue;
    result.push({
      kind: "semantic",
      document: resultDocument(record.document, includeProvenance),
      rank: index + 1,
      metric: hit.metric,
      distance: hit.distance,
      similarity: hit.similarity,
      model: hit.model,
      generation: hit.generation,
    });
    if (result.length >= limit) break;
  }
  return result;
}

export class SearchService {
  readonly #lexicalStore: LexicalStore;
  readonly #vectorStore: VectorStore;
  readonly #embedder: Embedder;
  readonly #documents: SearchDocumentRepository;

  constructor(dependencies: SearchServiceDependencies) {
    this.#lexicalStore = dependencies.lexicalStore;
    this.#vectorStore = dependencies.vectorStore;
    this.#embedder = dependencies.embedder;
    this.#documents = dependencies.documents;
  }

  async search(
    space: SpaceContext,
    input: SearchRequest,
  ): Promise<SearchResult> {
    assertSpaceContext(space);
    requireMemoryRead(space);
    const request = SearchRequestSchema.parse(input);
    const lexicalLimit = candidateLimit(
      request.limit,
      MAX_LEXICAL_BACKEND_CANDIDATES,
    );
    const semanticLimit = candidateLimit(
      request.limit,
      MAX_SEMANTIC_BACKEND_CANDIDATES,
    );
    const metadata = filtersAsMetadata(request.filters);

    const [lexicalResult, semanticResult] = await Promise.allSettled([
      this.#lexicalStore.search(space, {
        query: request.query,
        limit: lexicalLimit,
        ...(metadata === undefined ? {} : { metadata }),
      }),
      this.#semanticBackend(space, request.query, semanticLimit, metadata),
    ]);

    const backend = this.#collectBackendResults(lexicalResult, semanticResult);
    const warnings = new Set(backend.warnings);
    let partial = backend.partial;
    const ids = uniqueIds(backend.lexical, backend.semantic);
    let records: ReadonlyMap<string, SearchDocumentRecord> = new Map();

    if (ids.length > 0) {
      try {
        const hydrated = await this.#documents.getMany(space, ids);
        records = mapRecords(hydrated, new Set(ids));
      } catch {
        warnings.add("document_backend_unavailable");
        partial = true;
      }
    }

    const exact = exactHits(
      backend.lexical,
      records,
      request.filters,
      request.limit,
      request.includeProvenance,
      warnings,
    );
    const semantic = semanticHits(
      backend.semantic,
      backend.vectorState,
      records,
      request.filters,
      request.limit,
      request.includeProvenance,
      warnings,
    );
    if (warnings.size > backend.warnings.length) partial = true;

    return {
      protocolVersion: 1,
      exact: [...exact],
      semantic: [...semantic],
      partial,
      warnings: [...warnings],
    };
  }

  async open(
    space: SpaceContext,
    input: OpenRequest,
  ): Promise<SearchDocument | null> {
    assertSpaceContext(space);
    requireMemoryRead(space);
    const request = OpenRequestSchema.parse(input);
    const record = await this.#documents.open(space, request.documentId);
    return record === null || !record.current ? null : record.document;
  }

  async similar(
    space: SpaceContext,
    input: SimilarRequest,
  ): Promise<SimilarResult> {
    assertSpaceContext(space);
    requireMemoryRead(space);
    const request = SimilarRequestSchema.parse(input);
    const limit = candidateLimit(
      request.limit,
      MAX_SEMANTIC_BACKEND_CANDIDATES,
    );
    const warnings = new Set<string>();
    let partial = false;
    let backend: SemanticBackendResult;
    try {
      backend = await this.#semanticBackend(
        space,
        request.query,
        limit,
        filtersAsMetadata(request.filters),
      );
      partial = backend.partial;
      for (const warning of backend.warnings) warnings.add(warning);
    } catch {
      return {
        protocolVersion: 1,
        semantic: [],
        partial: true,
        warnings: ["semantic_backend_unavailable"],
      };
    }

    let records: ReadonlyMap<string, SearchDocumentRecord> = new Map();
    if (backend.hits.length > 0) {
      try {
        const requestedIds = new Set(backend.hits.map(({ id }) => id));
        records = mapRecords(
          await this.#documents.getMany(space, [...requestedIds]),
          requestedIds,
        );
      } catch {
        warnings.add("document_backend_unavailable");
        partial = true;
      }
    }
    const semantic = semanticHits(
      backend.hits,
      backend.state,
      records,
      request.filters,
      request.limit,
      request.includeProvenance,
      warnings,
    );
    if (warnings.size > backend.warnings.length) partial = true;
    return {
      protocolVersion: 1,
      semantic: [...semantic],
      partial,
      warnings: [...warnings],
    };
  }

  async #semanticBackend(
    space: SpaceContext,
    query: string,
    limit: number,
    metadata: Readonly<Record<string, JsonValue>> | undefined,
  ): Promise<SemanticBackendResult> {
    const [identity, state] = await Promise.all([
      this.#embedder.identity(),
      this.#vectorStore.describe(space),
    ]);
    if (
      identity.metric !== state.metric ||
      identity.model !== state.model ||
      identity.dimensions !== state.dimensions
    ) {
      return {
        hits: [],
        state,
        partial: true,
        warnings: ["semantic_index_model_mismatch"],
      };
    }
    const vectors = await this.#embedder.embed([boundSemanticInput(query)]);
    const vector = vectors[0];
    if (vector === undefined || vector.length !== identity.dimensions) {
      return {
        hits: [],
        state,
        partial: true,
        warnings: ["semantic_embedding_dimension_mismatch"],
      };
    }
    const hits = await this.#vectorStore.query(space, {
      values: [...vector],
      model: identity.model,
      generation: state.generation,
      limit,
      ...(metadata === undefined ? {} : { metadata }),
    });
    return {
      hits,
      state,
      partial: state.visibility === "eventual",
      warnings:
        state.visibility === "eventual" ? ["semantic_eventual_visibility"] : [],
    };
  }

  #collectBackendResults(
    lexical: PromiseSettledResult<readonly LexicalHit[]>,
    semantic: PromiseSettledResult<SemanticBackendResult>,
  ): BackendResults {
    const warnings: string[] = [];
    let partial = false;
    let lexicalHits: readonly LexicalHit[] = [];
    let semanticHitsResult: readonly VectorHit[] = [];
    let vectorState: VectorIndexState | null = null;

    if (lexical.status === "fulfilled") lexicalHits = lexical.value;
    else {
      warnings.push("exact_backend_unavailable");
      partial = true;
    }

    if (semantic.status === "fulfilled") {
      semanticHitsResult = semantic.value.hits;
      vectorState = semantic.value.state;
      warnings.push(...semantic.value.warnings);
      partial ||= semantic.value.partial;
    } else {
      warnings.push("semantic_backend_unavailable");
      partial = true;
    }

    return {
      lexical: lexicalHits,
      semantic: semanticHitsResult,
      vectorState,
      partial,
      warnings,
    };
  }
}
