import {
  ContractError,
  FactRecordSchema,
  assertSpaceContext,
  type Authority,
  type FactRecord,
  type LedgerStore,
  type Provenance,
  type SpaceContext,
} from "@memory-cortex/contracts";

const MAX_PAGE_SIZE = 100;
const MAX_PAGE_SCAN_ROWS = 10_000;
const MAX_PAGE_CURRENT_LOOKUPS = 512;
const MAX_SUMMARY_ROWS = 20_000;
const MAX_HISTORY_DEPTH = 256;
const MAX_ACTIVITY_WINDOW = 5_000;
const INTERNAL_INSTALL_PROBE_PATH = "/_system/install-probe";

export type MemoryFactStatus = "current" | "retracted" | "superseded";

export interface MemoryBrowseFilters {
  readonly authorities?: readonly Authority[];
  readonly provenanceKinds?: readonly Provenance["kind"][];
  readonly valueTypes?: readonly ("boolean" | "json" | "number" | "string")[];
  readonly entityId?: string;
  readonly pathPrefix?: string;
  readonly attribute?: string;
  readonly status?: MemoryFactStatus | "all";
}

export interface MemoryBrowseRequest {
  readonly cursor?: string;
  readonly limit: number;
  readonly filters?: MemoryBrowseFilters;
}

export interface MemoryBrowseEntry {
  readonly fact: FactRecord;
  readonly status: MemoryFactStatus;
}

export interface MemoryBrowseFacets {
  readonly scope: "page";
  readonly authorities: Readonly<Record<Authority, number>>;
  readonly provenanceKinds: Readonly<Record<Provenance["kind"], number>>;
  readonly valueTypes: Readonly<
    Record<"boolean" | "json" | "number" | "string" | "none", number>
  >;
  readonly statuses: Readonly<Record<MemoryFactStatus, number>>;
}

export interface MemoryBrowsePage {
  readonly facts: readonly MemoryBrowseEntry[];
  readonly facets: MemoryBrowseFacets;
  readonly nextCursor?: string;
  readonly scanTruncated: boolean;
}

export interface MemoryHistoryResult {
  readonly selected: FactRecord;
  readonly current: FactRecord;
  readonly history: readonly FactRecord[];
  readonly complete: boolean;
}

export type MemoryActivityKind =
  | "memory.asserted"
  | "memory.corrected"
  | "memory.promoted"
  | "memory.retracted";

export interface MemoryActivity {
  readonly sequence: number;
  readonly kind: MemoryActivityKind;
  readonly factId: string;
  readonly entityId: string;
  readonly path: string;
  readonly attribute: string;
  readonly authority: Authority;
  readonly observedAt: string;
}

export interface MemoryActivityPage {
  readonly events: readonly MemoryActivity[];
  readonly windowStartSequence: number;
  readonly earlierEventsMayExist: boolean;
}

export interface MemoryInspectionSummary {
  readonly chain: {
    readonly sequence: number;
    readonly revision: string | null;
    readonly hash: string | null;
  };
  readonly counts: {
    readonly factVersions: number;
    readonly currentMemories: number;
    readonly pendingReview: number;
    readonly retractedMemories: number;
  };
  readonly scanTruncated: boolean;
}

/**
 * Read-only, space-bound inspection over the canonical ledger. This service is
 * deliberately separate from search projections so native administration UI
 * never mistakes an eventually-consistent index for source of truth.
 */
export class MemoryInspectionService {
  readonly #space: SpaceContext;
  readonly #ledger: Pick<LedgerStore, "read" | "scan">;

  constructor(space: SpaceContext, ledger: Pick<LedgerStore, "read" | "scan">) {
    assertSpaceContext(space);
    this.#space = space;
    this.#ledger = ledger;
  }

  isBoundTo(space: SpaceContext): boolean {
    assertSpaceContext(space);
    return this.#space === space;
  }

  async list(input: MemoryBrowseRequest): Promise<MemoryBrowsePage> {
    this.#requireRead();
    const request = validateBrowseRequest(input);
    const after = parseCursor(request.cursor, "memories-v1");
    const matches: MemoryBrowseEntry[] = [];
    let scanned = 0;
    let lastScanned = after;
    let extraMatchSequence: number | undefined;
    let exhausted = false;
    let lookupBoundReached = false;
    const currentByLogicalKey = new Map<string, FactRecord | null>();

    for await (const fact of this.#scanFacts(after, MAX_PAGE_SCAN_ROWS)) {
      scanned += 1;
      if (!operatorVisible(fact)) {
        lastScanned = fact.chainSequence;
        continue;
      }
      if (!matchesStaticFilters(fact, request.filters)) {
        lastScanned = fact.chainSequence;
        continue;
      }
      const key = logicalKey(fact);
      let current = currentByLogicalKey.get(key);
      if (current === undefined && !currentByLogicalKey.has(key)) {
        if (currentByLogicalKey.size >= MAX_PAGE_CURRENT_LOOKUPS) {
          lookupBoundReached = true;
          break;
        }
        current = await this.#current(fact);
        currentByLogicalKey.set(key, current);
      }
      lastScanned = fact.chainSequence;
      const status = statusFromCurrent(fact, current ?? null);
      if (!matchesFilters(fact, status, request.filters)) continue;
      if (matches.length === request.limit) {
        extraMatchSequence = fact.chainSequence;
        break;
      }
      matches.push({ fact, status });
    }
    if (
      scanned < MAX_PAGE_SCAN_ROWS &&
      extraMatchSequence === undefined &&
      !lookupBoundReached
    ) {
      exhausted = true;
    }

    const lastReturned = matches.at(-1)?.fact.chainSequence;
    const nextAfter =
      extraMatchSequence !== undefined
        ? lastReturned
        : exhausted
          ? undefined
          : lastScanned;
    return Object.freeze({
      facts: Object.freeze(matches),
      facets: pageFacets(matches),
      ...(nextAfter === undefined || nextAfter <= after
        ? {}
        : { nextCursor: `memories-v1:${nextAfter}` }),
      scanTruncated:
        lookupBoundReached || (!exhausted && extraMatchSequence === undefined),
    });
  }

  async history(factId: string): Promise<MemoryHistoryResult | null> {
    this.#requireRead();
    validateId(factId, "Fact ID");
    const selected = await this.#fact(factId);
    if (selected === null) return null;
    const current = await this.#current(selected);
    if (current === null) {
      throw new TypeError("Ledger current-fact lookup lost an existing chain");
    }
    const history: FactRecord[] = [];
    const seen = new Set<string>();
    let cursor: FactRecord | null = current;
    let complete = true;
    while (cursor !== null) {
      if (history.length >= MAX_HISTORY_DEPTH) {
        complete = false;
        break;
      }
      if (seen.has(cursor.factId)) {
        complete = false;
        break;
      }
      seen.add(cursor.factId);
      history.push(cursor);
      cursor =
        cursor.replacesFactId === undefined
          ? null
          : await this.#fact(cursor.replacesFactId);
      if (cursor === null && history.at(-1)?.replacesFactId !== undefined) {
        complete = false;
      }
    }
    return Object.freeze({
      selected,
      current,
      history: Object.freeze(history),
      complete,
    });
  }

  async recentActivity(limit: number): Promise<MemoryActivityPage> {
    this.#requireRead();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError("Activity limit is invalid");
    }
    const head = await this.#head();
    const windowStartSequence = Math.max(
      0,
      head.sequence - MAX_ACTIVITY_WINDOW,
    );
    const events: MemoryActivity[] = [];
    for await (const fact of this.#scanFacts(
      windowStartSequence,
      MAX_ACTIVITY_WINDOW,
    )) {
      if (!operatorVisible(fact)) continue;
      events.push(activity(fact));
      if (events.length > limit) events.shift();
    }
    events.reverse();
    return Object.freeze({
      events: Object.freeze(events),
      windowStartSequence,
      earlierEventsMayExist: windowStartSequence > 0,
    });
  }

  async summary(): Promise<MemoryInspectionSummary> {
    this.#requireRead();
    const current = new Map<string, FactRecord>();
    let factVersions = 0;
    let scanned = 0;
    for await (const fact of this.#scanFacts(0, MAX_SUMMARY_ROWS)) {
      scanned += 1;
      if (!operatorVisible(fact)) continue;
      factVersions += 1;
      current.set(logicalKey(fact), fact);
    }
    let currentMemories = 0;
    let pendingReview = 0;
    let retractedMemories = 0;
    for (const fact of current.values()) {
      if (fact.tombstone || fact.value === null) {
        retractedMemories += 1;
      } else {
        currentMemories += 1;
        if (
          fact.authority === "connector" ||
          fact.authority === "session-miner"
        ) {
          pendingReview += 1;
        }
      }
    }
    const head = await this.#head();
    return Object.freeze({
      chain: Object.freeze(head),
      counts: Object.freeze({
        factVersions,
        currentMemories,
        pendingReview,
        retractedMemories,
      }),
      scanTruncated: scanned >= MAX_SUMMARY_ROWS && head.sequence > scanned,
    });
  }

  async *#scanFacts(
    afterSequence: number,
    maximum: number,
  ): AsyncIterable<FactRecord> {
    let cursor = afterSequence;
    let yielded = 0;
    while (yielded < maximum) {
      const limit = Math.min(1_000, maximum - yielded);
      let pageRows = 0;
      for await (const row of this.#ledger.scan(this.#space, {
        afterSequence: cursor,
        limit,
        kinds: ["fact"],
      })) {
        const fact = FactRecordSchema.parse(row.payload);
        if (row.sequence <= cursor || fact.chainSequence !== row.sequence) {
          throw new TypeError("Ledger fact scan is not strictly ordered");
        }
        cursor = row.sequence;
        pageRows += 1;
        yielded += 1;
        yield fact;
      }
      if (pageRows < limit) return;
    }
  }

  async #fact(factId: string): Promise<FactRecord | null> {
    const result = await this.#ledger.read(this.#space, {
      type: "get-fact",
      factId,
    });
    return result.type === "fact" ? result.fact : null;
  }

  async #current(
    fact: Pick<FactRecord, "attribute" | "entityId" | "path">,
  ): Promise<FactRecord | null> {
    const result = await this.#ledger.read(this.#space, {
      type: "get-current-fact",
      entityId: fact.entityId,
      path: fact.path,
      attribute: fact.attribute,
    });
    return result.type === "fact" ? result.fact : null;
  }

  async #head(): Promise<{
    readonly sequence: number;
    readonly revision: string | null;
    readonly hash: string | null;
  }> {
    const result = await this.#ledger.read(this.#space, {
      type: "get-chain-head",
    });
    if (result.type !== "chain-head") {
      throw new TypeError("Ledger returned the wrong chain-head result");
    }
    return {
      sequence: result.sequence,
      revision: result.revision,
      hash: result.hash,
    };
  }

  #requireRead(): void {
    if (this.#space.capabilities.has("memory:read")) return;
    throw new ContractError({
      protocolVersion: 1,
      code: "forbidden",
      message: "Memory read capability is required",
      retryable: false,
    });
  }
}

function operatorVisible(fact: Pick<FactRecord, "path">): boolean {
  return fact.path !== INTERNAL_INSTALL_PROBE_PATH;
}

function validateBrowseRequest(
  input: MemoryBrowseRequest,
): MemoryBrowseRequest {
  if (
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > MAX_PAGE_SIZE
  ) {
    throw new TypeError("Memory browse limit is invalid");
  }
  if (input.cursor !== undefined) parseCursor(input.cursor, "memories-v1");
  const filters = input.filters;
  if (filters !== undefined) {
    for (const [name, value] of [
      ["entity ID", filters.entityId],
      ["path prefix", filters.pathPrefix],
      ["attribute", filters.attribute],
    ] as const) {
      if (value !== undefined && (value.length < 1 || value.length > 512)) {
        throw new TypeError(`Memory ${name} filter is invalid`);
      }
    }
  }
  return input;
}

function parseCursor(value: string | undefined, prefix: string): number {
  if (value === undefined) return 0;
  const match = new RegExp(`^${prefix}:(\\d+)$`, "u").exec(value);
  const sequence = match === null ? Number.NaN : Number(match[1]);
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new TypeError("Memory cursor is invalid");
  }
  return sequence;
}

function validateId(value: string, name: string): void {
  if (typeof value !== "string" || value.length < 1 || value.length > 512) {
    throw new TypeError(`${name} is invalid`);
  }
}

function matchesFilters(
  fact: FactRecord,
  status: MemoryFactStatus,
  filters: MemoryBrowseFilters | undefined,
): boolean {
  if (filters === undefined) return status === "current";
  if (
    (filters.status ?? "current") !== "all" &&
    (filters.status ?? "current") !== status
  )
    return false;
  if (
    filters.authorities !== undefined &&
    !filters.authorities.includes(fact.authority)
  )
    return false;
  if (
    filters.provenanceKinds !== undefined &&
    !filters.provenanceKinds.includes(fact.provenance.kind)
  )
    return false;
  const valueType = fact.value?.type;
  if (
    filters.valueTypes !== undefined &&
    (valueType === undefined || !filters.valueTypes.includes(valueType))
  )
    return false;
  if (filters.entityId !== undefined && fact.entityId !== filters.entityId)
    return false;
  if (
    filters.pathPrefix !== undefined &&
    !fact.path.startsWith(filters.pathPrefix)
  )
    return false;
  if (filters.attribute !== undefined && fact.attribute !== filters.attribute)
    return false;
  return true;
}

function pageFacets(entries: readonly MemoryBrowseEntry[]): MemoryBrowseFacets {
  const authorities: Record<Authority, number> = {
    admin: 0,
    connector: 0,
    interactive: 0,
    "session-miner": 0,
  };
  const provenanceKinds: Record<Provenance["kind"], number> = {
    connector: 0,
    interactive: 0,
    promotion: 0,
    session: 0,
  };
  const valueTypes = { boolean: 0, json: 0, none: 0, number: 0, string: 0 };
  const statuses: Record<MemoryFactStatus, number> = {
    current: 0,
    retracted: 0,
    superseded: 0,
  };
  for (const { fact, status } of entries) {
    authorities[fact.authority] += 1;
    provenanceKinds[fact.provenance.kind] += 1;
    valueTypes[fact.value?.type ?? "none"] += 1;
    statuses[status] += 1;
  }
  return Object.freeze({
    scope: "page",
    authorities: Object.freeze(authorities),
    provenanceKinds: Object.freeze(provenanceKinds),
    valueTypes: Object.freeze(valueTypes),
    statuses: Object.freeze(statuses),
  });
}

function logicalKey(
  fact: Pick<FactRecord, "attribute" | "entityId" | "path">,
): string {
  return JSON.stringify([fact.entityId, fact.path, fact.attribute]);
}

function activity(fact: FactRecord): MemoryActivity {
  const kind: MemoryActivityKind =
    fact.tombstone || fact.value === null
      ? "memory.retracted"
      : fact.provenance.kind === "promotion"
        ? "memory.promoted"
        : fact.replacesFactId === undefined
          ? "memory.asserted"
          : "memory.corrected";
  return Object.freeze({
    sequence: fact.chainSequence,
    kind,
    factId: fact.factId,
    entityId: fact.entityId,
    path: fact.path,
    attribute: fact.attribute,
    authority: fact.authority,
    observedAt: fact.assertedAt,
  });
}

function matchesStaticFilters(
  fact: FactRecord,
  filters: MemoryBrowseFilters | undefined,
): boolean {
  if (filters === undefined) return true;
  if (
    filters.authorities !== undefined &&
    !filters.authorities.includes(fact.authority)
  )
    return false;
  if (
    filters.provenanceKinds !== undefined &&
    !filters.provenanceKinds.includes(fact.provenance.kind)
  )
    return false;
  const valueType = fact.value?.type;
  if (
    filters.valueTypes !== undefined &&
    (valueType === undefined || !filters.valueTypes.includes(valueType))
  )
    return false;
  if (filters.entityId !== undefined && fact.entityId !== filters.entityId)
    return false;
  if (
    filters.pathPrefix !== undefined &&
    !fact.path.startsWith(filters.pathPrefix)
  )
    return false;
  if (filters.attribute !== undefined && fact.attribute !== filters.attribute)
    return false;
  return true;
}

function statusFromCurrent(
  fact: FactRecord,
  current: FactRecord | null,
): MemoryFactStatus {
  if (current?.factId !== fact.factId) return "superseded";
  return fact.tombstone || fact.value === null ? "retracted" : "current";
}
