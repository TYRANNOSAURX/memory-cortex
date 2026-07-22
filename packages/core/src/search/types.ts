import type {
  Authority,
  JsonValue,
  SearchDocument,
  SpaceContext,
} from "@memory-cortex/contracts";

/**
 * Durable document state used to validate eventually-consistent search hits.
 * Implementations must resolve records inside the supplied space.
 */
export interface SearchDocumentRecord {
  readonly document: SearchDocument;
  readonly authority: Authority;
  readonly origin:
    "admin" | "connector" | "interactive" | "model-derived" | "session";
  readonly generation: number;
  readonly current: boolean;
}

/**
 * The source-of-truth seam for excerpts, current-generation checks, provenance,
 * and full open retrieval. Search indexes are never treated as authoritative.
 */
export interface SearchDocumentRepository {
  getMany(
    space: SpaceContext,
    documentIds: readonly string[],
  ): Promise<readonly SearchDocumentRecord[]>;
  open(
    space: SpaceContext,
    documentId: string,
  ): Promise<SearchDocumentRecord | null>;
}

export interface TrustedContextLimits {
  readonly maxItems: number;
  readonly maxCharacters: number;
}

export interface TrustedContextItem {
  readonly documentId: string;
  readonly title?: string;
  readonly excerpt: string;
  readonly sourceKind: string;
  readonly provenance: SearchDocument["provenance"];
}

export interface TrustedContextSelection {
  readonly items: readonly TrustedContextItem[];
  readonly characters: number;
  readonly excludedUntrusted: number;
  readonly excludedOverBudget: number;
}

export interface SearchMetadataFilter {
  readonly [key: string]: JsonValue;
}
