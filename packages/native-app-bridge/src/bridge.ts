import {
  ContractError,
  FactValueSchema,
  SearchRequestSchema,
  TimestampSchema,
  assertSpaceContext,
  type FactRecord,
  type FactValue,
  type ExactHit,
  type JsonValue,
  type LedgerCommandResult,
  type Provenance,
  type SemanticHit,
  type SpaceContext,
} from "@memory-cortex/contracts";
import type {
  HealthService,
  LedgerApplicationService,
  MemoryBrowseFilters,
  MemoryInspectionService,
  MemoryQueryService,
  SearchIndexStatusService,
  SearchService,
} from "@memory-cortex/core";

import {
  NATIVE_APP_PROTOCOL_NAME,
  NATIVE_APP_PROTOCOL_VERSION,
  NativeAppProtocolError,
  NativeAppUncorrelatableFrameError,
  failure,
  parseNativeAppRequest,
  success,
  type NativeAppDispatch,
  type NativeAppEvent,
  type NativeAppMemoryChangedEvent,
  type NativeAppRequest,
} from "./protocol.js";
import {
  parseNativeAppMethodParams,
  parseNativeAppMethodResult,
} from "./schemas.js";

const MAX_OPEN_SPACES = 16;
const MAX_PROPOSALS_PER_SPACE = 100;
const MAX_HYGIENE_SCAN_MEMORIES = 500;
const MAX_SESSION_TOKEN_ATTEMPTS = 8;
const MAX_SEARCH_HITS_TO_VERIFY = 200;

export interface NativeAppInstallDescriptor {
  readonly installId: string;
  readonly profile: string;
  readonly serverVersion: string;
}

export interface NativeAppSpaceDescriptor {
  readonly key: string;
  readonly displayName: string;
}

export interface NativeAppSpaceRuntime {
  readonly space: SpaceContext;
  readonly profile: string;
  readonly semantic: boolean;
  readonly ledger: Pick<
    LedgerApplicationService,
    | "getChainHead"
    | "getCurrentFact"
    | "getFact"
    | "getProvenance"
    | "isBoundTo"
    | "promoteFact"
    | "retractFact"
    | "supersedeFact"
  >;
  readonly inspection: Pick<
    MemoryInspectionService,
    "history" | "isBoundTo" | "list" | "recentActivity" | "summary"
  >;
  readonly memoryQueries: Pick<MemoryQueryService, "isBoundTo" | "pending">;
  readonly search: Pick<SearchService, "search">;
  readonly health: Pick<HealthService, "health" | "isBoundTo">;
  readonly indexStatus: Pick<
    SearchIndexStatusService,
    "indexStatus" | "isBoundTo"
  >;
  reconciliationRequired(): Promise<boolean>;
}

export interface NativeAppSpaceRuntimeHandle {
  readonly runtime: NativeAppSpaceRuntime;
  close(): Promise<void>;
}

export interface NativeAppBridgeOptions {
  readonly install: NativeAppInstallDescriptor;
  readonly spaces: readonly NativeAppSpaceDescriptor[];
  readonly openSpace: (
    spaceKey: string,
  ) => Promise<NativeAppSpaceRuntimeHandle>;
  /** Returns an opaque base64url-style token with at least 192 bits of entropy. */
  readonly randomToken: () => string;
  readonly now?: () => Date;
}

interface OpenSpaceState {
  readonly descriptor: NativeAppSpaceDescriptor;
  readonly token: string;
  readonly handle: NativeAppSpaceRuntimeHandle;
  readonly proposals: Map<string, HygieneProposal>;
}

type HygieneProposal = CorrectProposal | MergeProposal | RetractProposal;

interface ProposalBase {
  readonly proposalId: string;
  readonly confirmationToken: string;
  readonly createdAt: string;
  readonly baseRevision: string | null;
}

interface CorrectProposal extends ProposalBase {
  readonly action: "correct";
  readonly factId: string;
  readonly value: FactValue;
  readonly confidence?: number;
  readonly validAt?: string | null;
}

interface RetractProposal extends ProposalBase {
  readonly action: "retract";
  readonly factId: string;
  readonly reason: string;
  readonly duplicateProof?: DuplicateProof;
}

interface MergeProposal extends ProposalBase {
  readonly action: "merge";
  readonly sourceFactId: string;
  readonly targetFactId: string;
  readonly reason: "exact-value-duplicate" | "user-selected-duplicate";
}

interface ProposalPreview {
  readonly proposal: HygieneProposal;
  readonly stale: boolean;
  readonly currentFacts: readonly FactRecord[];
}

interface FactBinding {
  readonly factId: string;
  readonly revision: number;
  readonly valueHash: string;
}

interface DuplicateProof {
  readonly retained: FactBinding;
  readonly retracted: FactBinding;
}

interface StableFactSnapshot {
  readonly revision: string | null;
  readonly facts: readonly FactRecord[];
  readonly stale: boolean;
}

/**
 * Process-local supervisor for the native app. It owns opaque sessions and
 * supplies only space-bound application services; no database handle or raw
 * space identifier crosses the protocol.
 */
export class NativeAppBridge {
  readonly #options: NativeAppBridgeOptions;
  readonly #spacesByKey: ReadonlyMap<string, NativeAppSpaceDescriptor>;
  readonly #sessions = new Map<string, OpenSpaceState>();
  readonly #sessionBySpaceKey = new Map<string, OpenSpaceState>();
  readonly #now: () => Date;
  #closed = false;
  #negotiated = false;
  #tail: Promise<void> = Promise.resolve();

  constructor(options: NativeAppBridgeOptions) {
    validateOptions(options);
    this.#options = options;
    this.#spacesByKey = new Map(
      options.spaces.map((space) => [space.key, space]),
    );
    this.#now = options.now ?? (() => new Date());
  }

  handle(input: unknown): Promise<NativeAppDispatch> {
    const operation = this.#tail.then(() => this.#handle(input));
    this.#tail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  async close(): Promise<void> {
    await this.#tail;
    if (this.#closed) return;
    this.#closed = true;
    const states = [...this.#sessions.values()];
    this.#sessions.clear();
    this.#sessionBySpaceKey.clear();
    const results = await Promise.allSettled(
      states.map(({ handle }) => handle.close()),
    );
    if (results.some(({ status }) => status === "rejected")) {
      throw new Error("Native app bridge close failed");
    }
  }

  async #handle(input: unknown): Promise<NativeAppDispatch> {
    const requestId = safeRequestId(input);
    if (requestId === null) throw new NativeAppUncorrelatableFrameError();
    try {
      if (this.#closed) {
        throw new NativeAppProtocolError("temporarily_unavailable", true);
      }
      const request = parseNativeAppRequest(input);
      try {
        parseNativeAppMethodParams(request.method, request.params);
      } catch {
        throw new NativeAppProtocolError("invalid_request");
      }
      const result = await this.#dispatch(request);
      const checkedResult = parseNativeAppMethodResult(
        request.method,
        json(result.result),
      );
      return Object.freeze({
        response: success(request.id, checkedResult),
        events: Object.freeze(result.events),
      });
    } catch (error) {
      const mapped = mapError(error);
      return Object.freeze({
        response: failure(requestId, mapped.code, mapped.retryable),
        events: Object.freeze([]),
      });
    }
  }

  async #dispatch(request: NativeAppRequest): Promise<{
    readonly result: unknown;
    readonly events: readonly NativeAppEvent[];
  }> {
    if (request.method === "hello") {
      requireGlobal(request);
      const params = exactParams(request.params, ["supportedVersions"]);
      if (
        !Array.isArray(params["supportedVersions"]) ||
        params["supportedVersions"].length !== 1 ||
        params["supportedVersions"][0] !== NATIVE_APP_PROTOCOL_VERSION
      ) {
        throw new NativeAppProtocolError("invalid_request");
      }
      this.#negotiated = true;
      return {
        result: {
          protocol: NATIVE_APP_PROTOCOL_NAME,
          protocolVersion: NATIVE_APP_PROTOCOL_VERSION,
          bridgeVersion: this.#options.install.serverVersion,
          profile: this.#options.install.profile,
          spaces: this.#options.spaces.map(({ key, displayName }) => ({
            spaceHandle: key,
            displayName,
          })),
          capabilities: [
            "spaces.sessions",
            "system.summary",
            "activity.recent",
            "memories.read",
            "memories.versioned-write",
            "review.pending",
            "hygiene.preview",
            "hygiene.atomic-single-fact",
          ],
          limitations: [
            "live-processing-unavailable",
            "atomic-merge-unavailable",
          ],
        },
        events: [],
      };
    }
    if (!this.#negotiated) {
      throw new NativeAppProtocolError("handshake_required");
    }
    if (request.method === "spaces.open") {
      requireGlobal(request);
      const params = exactParams(request.params, ["spaceHandle"]);
      const spaceKey = requiredSafeId(params["spaceHandle"]);
      return { result: await this.#openSpace(spaceKey), events: [] };
    }

    const state = this.#requireSession(request);
    if (request.method === "spaces.close") {
      requireExactParams(request.params, []);
      await this.#closeSpace(state);
      return {
        result: { closed: true },
        events: [],
      };
    }
    switch (request.method) {
      case "system.summary":
        return {
          result: await this.#summary(state, request.params),
          events: [],
        };
      case "activity.recent":
        return {
          result: await this.#recentActivity(state, request.params),
          events: [],
        };
      case "memory.list":
        return { result: await this.#list(state, request.params), events: [] };
      case "memory.search":
        return {
          result: await this.#search(state, request.params),
          events: [],
        };
      case "memory.detail":
        return {
          result: await this.#detail(state, request.params),
          events: [],
        };
      case "review.pending":
        return {
          result: await this.#pending(state, request.params),
          events: [],
        };
      case "memory.promote":
        return this.#promote(state, request.params);
      case "memory.correct":
        return this.#correct(state, request.params);
      case "memory.retract":
        return this.#retract(state, request.params);
      case "hygiene.propose":
        return {
          result: await this.#propose(state, request.params),
          events: [],
        };
      case "hygiene.preview":
        return {
          result: await this.#preview(state, request.params),
          events: [],
        };
      case "hygiene.commit":
        return this.#commit(state, request.params);
    }
  }

  async #openSpace(spaceKey: string): Promise<unknown> {
    const descriptor = this.#spacesByKey.get(spaceKey);
    if (descriptor === undefined) throw new NativeAppProtocolError("not_found");
    const existing = this.#sessionBySpaceKey.get(spaceKey);
    if (existing !== undefined) return sessionResult(existing);
    if (this.#sessions.size >= MAX_OPEN_SPACES) {
      throw new NativeAppProtocolError("conflict");
    }
    const handle = await this.#options.openSpace(spaceKey);
    try {
      assertRuntimeBound(handle.runtime);
      const token = this.#newSessionToken();
      const state: OpenSpaceState = {
        descriptor,
        token,
        handle,
        proposals: new Map(),
      };
      this.#sessions.set(token, state);
      this.#sessionBySpaceKey.set(spaceKey, state);
      return sessionResult(state);
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async #closeSpace(state: OpenSpaceState): Promise<void> {
    this.#sessions.delete(state.token);
    this.#sessionBySpaceKey.delete(state.descriptor.key);
    state.proposals.clear();
    await state.handle.close();
  }

  #requireSession(request: NativeAppRequest): OpenSpaceState {
    if (request.spaceSession === undefined) {
      throw new NativeAppProtocolError("session_required");
    }
    const state = this.#sessions.get(request.spaceSession);
    if (state === undefined) {
      throw new NativeAppProtocolError("session_unavailable");
    }
    return state;
  }

  async #summary(
    state: OpenSpaceState,
    params: Readonly<Record<string, JsonValue>>,
  ): Promise<unknown> {
    requireExactParams(params, []);
    const runtime = state.handle.runtime;
    const [inspection, health, indexes, reconciliationRequired] =
      await Promise.all([
        runtime.inspection.summary(),
        runtime.health.health(),
        runtime.indexStatus.indexStatus(),
        runtime.reconciliationRequired(),
      ]);
    return {
      updatedAt: this.#timestamp(),
      space: {
        displayName: state.descriptor.displayName,
      },
      runtime: {
        profile: runtime.profile,
        semantic: runtime.semantic,
        reconciliationRequired,
      },
      health,
      indexes,
      ledger: {
        head: inspection.chain,
        counts: inspection.counts,
        countsPartial: inspection.scanTruncated,
      },
      observation: {
        mode: "recent-ledger-only",
        liveProcessingAvailable: false,
        activeMcpSessions: null,
      },
    };
  }

  async #recentActivity(
    state: OpenSpaceState,
    params: Readonly<Record<string, JsonValue>>,
  ): Promise<unknown> {
    const parsed = optionalLimit(params, 30);
    const page = await state.handle.runtime.inspection.recentActivity(parsed);
    return {
      events: page.events.map((event) => ({
        sequence: event.sequence,
        kind: event.kind,
        factId: event.factId,
        entityId: clip(event.entityId, 512),
        path: clip(event.path, 512),
        attribute: clip(event.attribute, 512),
        authority: event.authority,
        occurredAt: event.observedAt,
      })),
      windowStartSequence: page.windowStartSequence,
      earlierEventsMayExist: page.earlierEventsMayExist,
    };
  }

  async #list(
    state: OpenSpaceState,
    params: Readonly<Record<string, JsonValue>>,
  ): Promise<unknown> {
    const parsed = parseListParams(params);
    const [page, head] = await Promise.all([
      state.handle.runtime.inspection.list(parsed),
      state.handle.runtime.ledger.getChainHead(),
    ]);
    return {
      memories: page.facts.map(({ fact, status }) => factSummary(fact, status)),
      facets: page.facets,
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      partial: page.scanTruncated,
      headRevision: head.revision,
    };
  }

  async #search(
    state: OpenSpaceState,
    params: Readonly<Record<string, JsonValue>>,
  ): Promise<unknown> {
    let parsed;
    try {
      parsed = SearchRequestSchema.parse({
        protocolVersion: 1,
        ...params,
        includeProvenance: params["includeProvenance"] ?? true,
      });
    } catch {
      throw new NativeAppProtocolError("invalid_request");
    }
    const [found, head] = await Promise.all([
      state.handle.runtime.search.search(state.handle.runtime.space, parsed),
      state.handle.runtime.ledger.getChainHead(),
    ]);
    const candidates = [
      ...found.exact.map((hit) => ({ hit, kind: "exact" as const })),
      ...found.semantic.map((hit) => ({ hit, kind: "semantic" as const })),
    ];
    const verificationBoundReached =
      candidates.length > MAX_SEARCH_HITS_TO_VERIFY;
    const verified: typeof candidates = [];
    let nonFactOmitted = false;
    for (const candidate of candidates.slice(0, MAX_SEARCH_HITS_TO_VERIFY)) {
      const fact = await state.handle.runtime.ledger.getFact(
        candidate.hit.document.documentId,
      );
      if (fact === null) {
        nonFactOmitted = true;
        continue;
      }
      verified.push(candidate);
    }
    const items = new Map<string, ReturnType<typeof searchItem>>();
    for (const { hit, kind } of verified) {
      if (kind === "exact") {
        items.set(hit.document.documentId, searchItem(hit, kind));
        continue;
      }
      const existing = items.get(hit.document.documentId);
      if (existing === undefined) {
        items.set(hit.document.documentId, searchItem(hit, kind));
      } else {
        items.set(hit.document.documentId, {
          ...existing,
          matchKinds: ["exact", "semantic"],
          semanticSimilarity: hit.similarity,
        });
      }
    }
    const resultLimitApplied = items.size > parsed.limit;
    const warnings = new Set(found.warnings);
    if (nonFactOmitted) warnings.add("non_fact_search_hits_omitted");
    if (verificationBoundReached)
      warnings.add("search_verification_bound_reached");
    if (resultLimitApplied) warnings.add("result_limit_applied");
    return {
      items: [...items.values()].slice(0, parsed.limit),
      partial:
        found.partial ||
        nonFactOmitted ||
        verificationBoundReached ||
        resultLimitApplied,
      warnings: [...warnings].slice(0, 16).map((warning) => clip(warning, 128)),
      headRevision: head.revision,
    };
  }

  async #detail(
    state: OpenSpaceState,
    params: Readonly<Record<string, JsonValue>>,
  ): Promise<unknown> {
    const value = exactParams(params, ["factId"]);
    const factId = requiredSafeId(value["factId"]);
    const [history, provenance] = await Promise.all([
      state.handle.runtime.inspection.history(factId),
      state.handle.runtime.ledger.getProvenance(factId),
    ]);
    if (history === null || provenance === null) {
      throw new NativeAppProtocolError("not_found");
    }
    const head = await state.handle.runtime.ledger.getChainHead();
    return {
      selectedFactId: history.selected.factId,
      currentFactId: history.current.factId,
      headRevision: head.revision,
      isCurrent: history.selected.factId === history.current.factId,
      selected: factDetail(
        history.selected,
        history.selected.factId === history.current.factId
          ? history.selected.tombstone
            ? "retracted"
            : "current"
          : "superseded",
      ),
      current: factDetail(
        history.current,
        history.current.tombstone ? "retracted" : "current",
      ),
      history: history.history.map((fact, index) =>
        factSummary(
          fact,
          index === 0
            ? fact.tombstone
              ? "retracted"
              : "current"
            : "superseded",
        ),
      ),
      historyComplete: history.complete,
      provenance: [provenance.root, ...provenance.ancestors].map(
        provenanceSummary,
      ),
      provenanceComplete: provenance.complete,
    };
  }

  async #pending(
    state: OpenSpaceState,
    params: Readonly<Record<string, JsonValue>>,
  ): Promise<unknown> {
    const value = exactParams(params, [], ["cursor", "limit"]);
    const cursor = optionalString(value["cursor"]);
    const limit = optionalInteger(value["limit"], 20, 1, 100);
    const [page, head] = await Promise.all([
      state.handle.runtime.memoryQueries.pending({
        limit,
        ...(cursor === undefined ? {} : { cursor }),
      }),
      state.handle.runtime.ledger.getChainHead(),
    ]);
    return {
      candidates: page.facts.map((fact) => factSummary(fact, "current")),
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      headRevision: head.revision,
    };
  }

  async #promote(
    state: OpenSpaceState,
    params: Readonly<Record<string, JsonValue>>,
  ): Promise<{
    readonly result: unknown;
    readonly events: readonly NativeAppEvent[];
  }> {
    const value = exactParams(params, ["expectedRevision", "factId"]);
    const factId = requiredSafeId(value["factId"]);
    const expectedRevision = requiredSafeId(value["expectedRevision"]);
    const result = await state.handle.runtime.ledger.promoteFact(factId, {
      expectedRevision,
    });
    return this.#mutationResult(state, "promote", factId, result);
  }

  async #correct(
    state: OpenSpaceState,
    params: Readonly<Record<string, JsonValue>>,
  ): Promise<{
    readonly result: unknown;
    readonly events: readonly NativeAppEvent[];
  }> {
    const input = parseCorrectParams(params);
    const current = await requireCurrent(state, input.factId);
    const result = await state.handle.runtime.ledger.supersedeFact(
      current.factId,
      replacementFact(current, input),
      this.#provenance(),
      { expectedRevision: input.expectedRevision },
    );
    return this.#mutationResult(state, "correct", current.factId, result);
  }

  async #retract(
    state: OpenSpaceState,
    params: Readonly<Record<string, JsonValue>>,
  ): Promise<{
    readonly result: unknown;
    readonly events: readonly NativeAppEvent[];
  }> {
    const input = parseRetractParams(params);
    await requireCurrent(state, input.factId);
    const result = await state.handle.runtime.ledger.retractFact(
      input.factId,
      input.reason,
      this.#provenance(),
      { expectedRevision: input.expectedRevision },
    );
    return this.#mutationResult(state, "retract", input.factId, result);
  }

  async #propose(
    state: OpenSpaceState,
    params: Readonly<Record<string, JsonValue>>,
  ): Promise<unknown> {
    const action = params["action"];
    if (action === "scan") return this.#scanHygiene(state, params);
    let proposal: HygieneProposal;
    if (action === "correct") {
      const input = parseCorrectParams(params, true);
      const snapshot = await this.#stableCurrentSnapshot(state, [
        { factId: input.factId },
      ]);
      if (snapshot.stale) {
        throw new NativeAppProtocolError("stale_precondition");
      }
      proposal = {
        ...this.#proposalBase(snapshot.revision),
        action,
        factId: input.factId,
        value: input.value,
        ...(input.confidence === undefined
          ? {}
          : { confidence: input.confidence }),
        ...(input.validAt === undefined ? {} : { validAt: input.validAt }),
      };
    } else if (action === "retract") {
      const input = parseRetractParams(params, true);
      const bindings =
        input.duplicateProof === undefined
          ? [{ factId: input.factId }]
          : [input.duplicateProof.retracted, input.duplicateProof.retained];
      const snapshot = await this.#stableCurrentSnapshot(state, bindings);
      if (snapshot.stale) {
        throw new NativeAppProtocolError("stale_precondition");
      }
      if (
        input.duplicateProof !== undefined &&
        !isScopedExactDuplicate(snapshot.facts[0], snapshot.facts[1])
      ) {
        throw new NativeAppProtocolError("stale_precondition");
      }
      proposal = {
        ...this.#proposalBase(snapshot.revision),
        action,
        factId: input.factId,
        reason: input.reason,
        ...(input.duplicateProof === undefined
          ? {}
          : { duplicateProof: input.duplicateProof }),
      };
    } else if (action === "merge") {
      const input = parseMergeParams(params);
      if (input.sourceFactId === input.targetFactId) {
        throw new NativeAppProtocolError("invalid_request");
      }
      const snapshot = await this.#stableCurrentSnapshot(state, [
        { factId: input.sourceFactId },
        { factId: input.targetFactId },
      ]);
      if (snapshot.stale) {
        throw new NativeAppProtocolError("stale_precondition");
      }
      proposal = {
        ...this.#proposalBase(snapshot.revision),
        action,
        sourceFactId: input.sourceFactId,
        targetFactId: input.targetFactId,
        reason: "user-selected-duplicate",
      };
    } else {
      throw new NativeAppProtocolError("invalid_request");
    }
    this.#storeProposal(state, proposal);
    return publicProposal(proposal);
  }

  async #scanHygiene(
    state: OpenSpaceState,
    params: Readonly<Record<string, JsonValue>>,
  ): Promise<unknown> {
    const values = exactParams(params, ["action"], ["limit"]);
    const limit = optionalInteger(values["limit"], 20, 1, 50);
    const memories: FactRecord[] = [];
    let cursor: string | undefined;
    let partial = false;
    do {
      const page = await state.handle.runtime.inspection.list({
        limit: Math.min(100, MAX_HYGIENE_SCAN_MEMORIES - memories.length),
        ...(cursor === undefined ? {} : { cursor }),
      });
      memories.push(...page.facts.map(({ fact }) => fact));
      cursor = page.nextCursor;
      partial ||= page.scanTruncated;
    } while (
      cursor !== undefined &&
      memories.length < MAX_HYGIENE_SCAN_MEMORIES
    );
    if (cursor !== undefined) partial = true;

    const groups = new Map<string, FactRecord[]>();
    for (const fact of memories) {
      if (fact.value === null || fact.tombstone) continue;
      // An identical rendered value is not enough to call two memories a
      // duplicate. "Open" can be a project status, a door state, or a task
      // state. Limit automatic candidates to the same entity and attribute;
      // paths may differ because imports and migrations can legitimately
      // create two logical locations with the same field name.
      const key = JSON.stringify([
        fact.entityId,
        fact.attribute,
        fact.value.type,
        fact.valueHash,
      ]);
      const group = groups.get(key) ?? [];
      group.push(fact);
      groups.set(key, group);
    }
    const proposals: MergeProposal[] = [];
    const head = await state.handle.runtime.ledger.getChainHead();
    for (const group of groups.values()) {
      const logical = new Map(group.map((fact) => [logicalKey(fact), fact]));
      if (logical.size < 2) continue;
      const ranked = [...logical.values()].sort(compareMergeTarget);
      const target = ranked[0];
      if (target === undefined) continue;
      for (const source of ranked.slice(1)) {
        const proposal: MergeProposal = {
          ...this.#proposalBase(head.revision),
          action: "merge",
          sourceFactId: source.factId,
          targetFactId: target.factId,
          reason: "exact-value-duplicate",
        };
        this.#storeProposal(state, proposal);
        proposals.push(proposal);
        if (proposals.length >= limit) break;
      }
      if (proposals.length >= limit) break;
    }
    return {
      scan: {
        examined: memories.length,
        partial,
        supportedChecks: ["exact-value-duplicates"],
        unsupportedChecks: [
          "semantic-duplicates-require-model-policy",
          "staleness-requires-domain-retention-policy",
          "contradictions-require-domain-schema",
        ],
      },
      proposals: proposals.map(publicProposal),
    };
  }

  async #preview(
    state: OpenSpaceState,
    params: Readonly<Record<string, JsonValue>>,
  ): Promise<unknown> {
    const value = exactParams(params, ["proposalId"]);
    const proposalId = requiredSafeId(value["proposalId"]);
    const proposal = state.proposals.get(proposalId);
    if (proposal === undefined) throw new NativeAppProtocolError("not_found");
    return publicPreview(await this.#proposalPreview(state, proposal));
  }

  async #commit(
    state: OpenSpaceState,
    params: Readonly<Record<string, JsonValue>>,
  ): Promise<{
    readonly result: unknown;
    readonly events: readonly NativeAppEvent[];
  }> {
    const value = exactParams(params, ["confirmationToken", "proposalId"]);
    const proposalId = requiredSafeId(value["proposalId"]);
    const confirmationToken = requiredToken(value["confirmationToken"]);
    const proposal = state.proposals.get(proposalId);
    if (proposal === undefined) throw new NativeAppProtocolError("not_found");
    if (!constantTimeEqual(confirmationToken, proposal.confirmationToken)) {
      throw new NativeAppProtocolError("invalid_request");
    }
    if (proposal.action === "merge") {
      throw new NativeAppProtocolError("operation_not_supported");
    }
    const preview = await this.#proposalPreview(state, proposal);
    if (preview.stale) throw new NativeAppProtocolError("stale_precondition");
    const current = preview.currentFacts[0];
    if (current === undefined) throw new NativeAppProtocolError("not_found");
    const options =
      proposal.baseRevision === null
        ? {}
        : { expectedRevision: proposal.baseRevision };
    const result =
      proposal.action === "correct"
        ? await state.handle.runtime.ledger.supersedeFact(
            current.factId,
            replacementFact(current, proposal),
            this.#provenance(),
            options,
          )
        : await state.handle.runtime.ledger.retractFact(
            current.factId,
            proposal.reason,
            this.#provenance(),
            options,
          );
    const dispatched = await this.#mutationResult(
      state,
      proposal.action,
      current.factId,
      result,
    );
    if (result.status === "applied" || result.status === "idempotent-replay") {
      state.proposals.delete(proposal.proposalId);
    }
    return dispatched;
  }

  async #proposalPreview(
    state: OpenSpaceState,
    proposal: HygieneProposal,
  ): Promise<ProposalPreview> {
    if (
      proposal.action === "retract" &&
      proposal.duplicateProof !== undefined
    ) {
      const snapshot = await this.#stableCurrentSnapshot(
        state,
        [proposal.duplicateProof.retracted, proposal.duplicateProof.retained],
        proposal.baseRevision,
      );
      return {
        proposal,
        stale:
          snapshot.stale ||
          !isScopedExactDuplicate(snapshot.facts[0], snapshot.facts[1]),
        currentFacts: snapshot.facts,
      };
    }
    const ids =
      proposal.action === "merge"
        ? [proposal.sourceFactId, proposal.targetFactId]
        : [proposal.factId];
    const facts = await Promise.all(
      ids.map((factId) => state.handle.runtime.ledger.getFact(factId)),
    );
    const currentFacts: FactRecord[] = [];
    let stale = facts.some((fact) => fact === null);
    for (const fact of facts) {
      if (fact === null) continue;
      const current = await state.handle.runtime.ledger.getCurrentFact(
        fact.entityId,
        fact.path,
        fact.attribute,
      );
      if (current?.factId !== fact.factId) stale = true;
      currentFacts.push(current ?? fact);
    }
    const head = await state.handle.runtime.ledger.getChainHead();
    stale ||= head.revision !== proposal.baseRevision;
    return { proposal, stale, currentFacts };
  }

  /**
   * Reads a set of current facts inside an optimistic stable-head snapshot.
   * A cross-process writer either changes one of the two observed head values,
   * or loses the expected-revision race when the later ledger command commits.
   * Binding each fact's immutable chain revision and complete value hash keeps
   * a truncated display preview out of the authorization decision.
   */
  async #stableCurrentSnapshot(
    state: OpenSpaceState,
    bindings: readonly (Pick<FactBinding, "factId"> &
      Partial<Pick<FactBinding, "revision" | "valueHash">>)[],
    requiredRevision?: string | null,
  ): Promise<StableFactSnapshot> {
    const before = await state.handle.runtime.ledger.getChainHead();
    const selected = await Promise.all(
      bindings.map(({ factId }) => state.handle.runtime.ledger.getFact(factId)),
    );
    const current = await Promise.all(
      selected.map((fact) =>
        fact === null
          ? Promise.resolve(null)
          : state.handle.runtime.ledger.getCurrentFact(
              fact.entityId,
              fact.path,
              fact.attribute,
            ),
      ),
    );
    const after = await state.handle.runtime.ledger.getChainHead();
    const facts: FactRecord[] = [];
    let stale =
      before.revision !== after.revision ||
      (requiredRevision !== undefined &&
        (before.revision !== requiredRevision ||
          after.revision !== requiredRevision));
    for (const [index, binding] of bindings.entries()) {
      const fact = selected[index];
      const currentFact = current[index];
      if (
        fact === undefined ||
        fact === null ||
        currentFact === undefined ||
        currentFact === null
      ) {
        stale = true;
        continue;
      }
      if (
        fact.tombstone ||
        fact.value === null ||
        currentFact.factId !== fact.factId ||
        (binding.revision !== undefined &&
          fact.chainSequence !== binding.revision) ||
        (binding.valueHash !== undefined &&
          fact.valueHash !== binding.valueHash)
      ) {
        stale = true;
      }
      facts.push(currentFact);
    }
    if (facts.length !== bindings.length) stale = true;
    return { revision: after.revision, facts, stale };
  }

  #proposalBase(revision: string | null): ProposalBase {
    return {
      proposalId: `proposal:${this.#newToken()}`,
      confirmationToken: this.#newToken(),
      createdAt: this.#timestamp(),
      baseRevision: revision,
    };
  }

  #storeProposal(state: OpenSpaceState, proposal: HygieneProposal): void {
    if (state.proposals.size >= MAX_PROPOSALS_PER_SPACE) {
      const oldest = state.proposals.keys().next().value as string | undefined;
      if (oldest !== undefined) state.proposals.delete(oldest);
    }
    state.proposals.set(proposal.proposalId, proposal);
  }

  async #mutationResult(
    state: OpenSpaceState,
    operation: "correct" | "promote" | "retract",
    sourceFactId: string,
    result: LedgerCommandResult,
  ): Promise<{
    readonly result: unknown;
    readonly events: readonly NativeAppEvent[];
  }> {
    if (result.status === "rejected") {
      throw contractCode(result.error.code, result.error.retryable);
    }
    if (result.status === "stale-precondition") {
      throw new NativeAppProtocolError("stale_precondition");
    }
    const selected = await state.handle.runtime.ledger.getFact(sourceFactId);
    const current =
      selected === null
        ? null
        : await state.handle.runtime.ledger.getCurrentFact(
            selected.entityId,
            selected.path,
            selected.attribute,
          );
    const headRevision = result.revision;
    const mutation = {
      operation,
      status: result.status,
      previousFactId: sourceFactId,
      currentFactId:
        current?.factId ??
        (result.status === "duplicate" ? result.existingResourceId : null),
      headRevision,
      chainSequence: result.status === "applied" ? result.chainSequence : null,
    };
    const event: NativeAppMemoryChangedEvent | undefined =
      result.status === "applied"
        ? Object.freeze({
            version: NATIVE_APP_PROTOCOL_VERSION,
            event: "memory.changed",
            spaceSession: state.token,
            payload: json(mutation),
          })
        : undefined;
    return {
      result: mutation,
      events: event === undefined ? [] : Object.freeze([event]),
    };
  }

  #provenance(): Provenance {
    return Object.freeze({
      kind: "interactive",
      sourceId: `native-app:${this.#newToken()}`,
      observedAt: this.#timestamp(),
    });
  }

  #newToken(): string {
    const token = this.#options.randomToken();
    if (!/^[A-Za-z0-9_-]{32,256}$/u.test(token)) {
      throw new TypeError(
        "Native app token generator returned an invalid token",
      );
    }
    return token;
  }

  #newSessionToken(): string {
    for (let attempt = 0; attempt < MAX_SESSION_TOKEN_ATTEMPTS; attempt += 1) {
      const token = this.#newToken();
      if (!this.#sessions.has(token)) return token;
    }
    throw new NativeAppProtocolError("temporarily_unavailable", true);
  }

  #timestamp(): string {
    const date = this.#now();
    if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
      throw new TypeError("Native app clock returned an invalid date");
    }
    return date.toISOString();
  }
}

function validateOptions(options: NativeAppBridgeOptions): void {
  requiredSafeId(options.install.installId);
  requiredSafeId(options.install.profile);
  if (
    typeof options.install.serverVersion !== "string" ||
    !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/u.test(
      options.install.serverVersion,
    )
  ) {
    throw new TypeError("Native app server version is invalid");
  }
  if (options.spaces.length < 1 || options.spaces.length > MAX_OPEN_SPACES) {
    throw new TypeError("Native app space inventory is invalid");
  }
  const keys = new Set<string>();
  for (const space of options.spaces) {
    requiredSafeId(space.key);
    if (
      typeof space.displayName !== "string" ||
      space.displayName.trim().length < 1 ||
      space.displayName.length > 256 ||
      keys.has(space.key)
    ) {
      throw new TypeError("Native app space inventory is invalid");
    }
    keys.add(space.key);
  }
}

function assertRuntimeBound(runtime: NativeAppSpaceRuntime): void {
  assertSpaceContext(runtime.space);
  if (
    !runtime.ledger.isBoundTo(runtime.space) ||
    !runtime.inspection.isBoundTo(runtime.space) ||
    !runtime.memoryQueries.isBoundTo(runtime.space) ||
    !runtime.health.isBoundTo(runtime.space) ||
    !runtime.indexStatus.isBoundTo(runtime.space)
  ) {
    throw new TypeError(
      "Native app services are not bound to one SpaceContext",
    );
  }
}

function sessionResult(state: OpenSpaceState): unknown {
  return {
    spaceSession: state.token,
    space: { displayName: state.descriptor.displayName },
  };
}

function requireGlobal(request: NativeAppRequest): void {
  if (request.spaceSession !== undefined) {
    throw new NativeAppProtocolError("invalid_request");
  }
}

function exactParams(
  params: Readonly<Record<string, JsonValue>>,
  required: readonly string[],
  optional: readonly string[] = [],
): Readonly<Record<string, JsonValue>> {
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(params);
  if (
    keys.some((key) => !allowed.has(key)) ||
    required.some((key) => !Object.prototype.hasOwnProperty.call(params, key))
  ) {
    throw new NativeAppProtocolError("invalid_request");
  }
  return params;
}

function requireExactParams(
  params: Readonly<Record<string, JsonValue>>,
  required: readonly string[],
): void {
  exactParams(params, required);
}

function optionalLimit(
  params: Readonly<Record<string, JsonValue>>,
  defaultValue: number,
): number {
  const value = exactParams(params, [], ["limit"]);
  return optionalInteger(value["limit"], defaultValue, 1, 100);
}

function parseListParams(params: Readonly<Record<string, JsonValue>>): {
  readonly cursor?: string;
  readonly limit: number;
  readonly filters?: MemoryBrowseFilters;
} {
  const value = exactParams(params, [], ["cursor", "filters", "limit"]);
  const cursor = optionalString(value["cursor"]);
  const limit = optionalInteger(value["limit"], 40, 1, 100);
  const filtersValue = value["filters"];
  const filters =
    filtersValue === undefined ? undefined : parseBrowseFilters(filtersValue);
  return {
    limit,
    ...(cursor === undefined ? {} : { cursor }),
    ...(filters === undefined ? {} : { filters }),
  };
}

function parseBrowseFilters(value: JsonValue): MemoryBrowseFilters {
  if (!isRecord(value)) throw new NativeAppProtocolError("invalid_request");
  exactParams(
    value,
    [],
    [
      "attribute",
      "authorities",
      "entityId",
      "pathPrefix",
      "provenanceKinds",
      "status",
      "valueTypes",
    ],
  );
  const status = value["status"];
  if (
    status !== undefined &&
    !["all", "current", "retracted", "superseded"].includes(String(status))
  ) {
    throw new NativeAppProtocolError("invalid_request");
  }
  const authorities = optionalEnumArray(value["authorities"], [
    "admin",
    "connector",
    "interactive",
    "session-miner",
  ] as const);
  const provenanceKinds = optionalEnumArray(value["provenanceKinds"], [
    "connector",
    "interactive",
    "promotion",
    "session",
  ] as const);
  const valueTypes = optionalEnumArray(value["valueTypes"], [
    "boolean",
    "json",
    "number",
    "string",
  ] as const);
  const entityId = optionalString(value["entityId"]);
  const pathPrefix = optionalString(value["pathPrefix"]);
  const attribute = optionalString(value["attribute"]);
  return {
    ...(authorities === undefined ? {} : { authorities }),
    ...(provenanceKinds === undefined ? {} : { provenanceKinds }),
    ...(valueTypes === undefined ? {} : { valueTypes }),
    ...(entityId === undefined ? {} : { entityId }),
    ...(pathPrefix === undefined ? {} : { pathPrefix }),
    ...(attribute === undefined ? {} : { attribute }),
    ...(status === undefined
      ? {}
      : {
          status: status as "all" | "current" | "retracted" | "superseded",
        }),
  };
}

interface CorrectInput {
  readonly factId: string;
  readonly value: FactValue;
  readonly confidence?: number;
  readonly validAt?: string | null;
  readonly expectedRevision?: string;
}

function parseCorrectParams(
  params: Readonly<Record<string, JsonValue>>,
): CorrectInput & { readonly expectedRevision: string };
function parseCorrectParams(
  params: Readonly<Record<string, JsonValue>>,
  withAction: true,
): CorrectInput;
function parseCorrectParams(
  params: Readonly<Record<string, JsonValue>>,
  withAction = false,
): CorrectInput {
  const value = exactParams(
    params,
    withAction
      ? ["action", "factId", "value"]
      : ["expectedRevision", "factId", "value"],
    ["confidence", "validAt"],
  );
  if (withAction && value["action"] !== "correct") {
    throw new NativeAppProtocolError("invalid_request");
  }
  let factValue: FactValue;
  try {
    factValue = FactValueSchema.parse(value["value"]);
  } catch {
    throw new NativeAppProtocolError("invalid_request");
  }
  const confidence = value["confidence"];
  if (
    confidence !== undefined &&
    (typeof confidence !== "number" || confidence < 0 || confidence > 1)
  ) {
    throw new NativeAppProtocolError("invalid_request");
  }
  const validAtValue = value["validAt"];
  const expectedRevision = withAction
    ? undefined
    : requiredSafeId(value["expectedRevision"]);
  let validAt: string | null | undefined;
  if (validAtValue === null) validAt = null;
  else if (validAtValue !== undefined) {
    try {
      validAt = TimestampSchema.parse(validAtValue);
    } catch {
      throw new NativeAppProtocolError("invalid_request");
    }
  }
  return {
    factId: requiredSafeId(value["factId"]),
    value: factValue,
    ...(confidence === undefined ? {} : { confidence }),
    ...(validAt === undefined ? {} : { validAt }),
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  };
}

interface RetractInput {
  readonly factId: string;
  readonly reason: string;
  readonly expectedRevision?: string;
  readonly duplicateProof?: DuplicateProof;
}

function parseRetractParams(
  params: Readonly<Record<string, JsonValue>>,
): RetractInput & { readonly expectedRevision: string };
function parseRetractParams(
  params: Readonly<Record<string, JsonValue>>,
  withAction: true,
): RetractInput;
function parseRetractParams(
  params: Readonly<Record<string, JsonValue>>,
  withAction = false,
): RetractInput {
  const value = exactParams(
    params,
    withAction
      ? ["action", "factId", "reason"]
      : ["expectedRevision", "factId", "reason"],
    withAction ? ["duplicateProof"] : [],
  );
  if (withAction && value["action"] !== "retract") {
    throw new NativeAppProtocolError("invalid_request");
  }
  const reason = value["reason"];
  if (
    typeof reason !== "string" ||
    reason.trim().length < 1 ||
    reason.length > 512
  ) {
    throw new NativeAppProtocolError("invalid_request");
  }
  const factId = requiredSafeId(value["factId"]);
  const duplicateProof =
    withAction && value["duplicateProof"] !== undefined
      ? parseDuplicateProof(value["duplicateProof"])
      : undefined;
  if (
    duplicateProof !== undefined &&
    duplicateProof.retracted.factId !== factId
  ) {
    throw new NativeAppProtocolError("invalid_request");
  }
  return {
    factId,
    reason: reason.trim(),
    ...(duplicateProof === undefined ? {} : { duplicateProof }),
    ...(withAction
      ? {}
      : {
          expectedRevision: requiredSafeId(value["expectedRevision"]),
        }),
  };
}

function parseDuplicateProof(value: JsonValue): DuplicateProof {
  if (!isRecord(value)) throw new NativeAppProtocolError("invalid_request");
  const proof = exactParams(value, ["retained", "retracted"]);
  const retained = parseFactBinding(proof["retained"]);
  const retracted = parseFactBinding(proof["retracted"]);
  if (
    retained.factId === retracted.factId ||
    retained.valueHash !== retracted.valueHash
  ) {
    throw new NativeAppProtocolError("invalid_request");
  }
  return { retained, retracted };
}

function parseFactBinding(value: JsonValue | undefined): FactBinding {
  if (value === undefined || !isRecord(value)) {
    throw new NativeAppProtocolError("invalid_request");
  }
  const binding = exactParams(value, ["factId", "revision", "valueHash"]);
  const revision = binding["revision"];
  const valueHash = binding["valueHash"];
  if (
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    typeof valueHash !== "string" ||
    !/^sha256:[a-f0-9]{64}$/u.test(valueHash)
  ) {
    throw new NativeAppProtocolError("invalid_request");
  }
  return {
    factId: requiredSafeId(binding["factId"]),
    revision,
    valueHash,
  };
}

function parseMergeParams(params: Readonly<Record<string, JsonValue>>): {
  readonly sourceFactId: string;
  readonly targetFactId: string;
} {
  const value = exactParams(params, ["action", "sourceFactId", "targetFactId"]);
  if (value["action"] !== "merge") {
    throw new NativeAppProtocolError("invalid_request");
  }
  return {
    sourceFactId: requiredSafeId(value["sourceFactId"]),
    targetFactId: requiredSafeId(value["targetFactId"]),
  };
}

function replacementFact(current: FactRecord, input: CorrectInput) {
  return {
    entityId: current.entityId,
    path: current.path,
    attribute: current.attribute,
    value: input.value,
    confidence: input.confidence ?? current.confidence,
    ...(input.validAt === null
      ? {}
      : input.validAt !== undefined
        ? { validAt: input.validAt }
        : current.validAt === undefined
          ? {}
          : { validAt: current.validAt }),
  };
}

async function requireCurrent(
  state: OpenSpaceState,
  factId: string,
): Promise<FactRecord> {
  const selected = await state.handle.runtime.ledger.getFact(factId);
  if (selected === null || selected.tombstone || selected.value === null) {
    throw new NativeAppProtocolError("not_found");
  }
  const current = await state.handle.runtime.ledger.getCurrentFact(
    selected.entityId,
    selected.path,
    selected.attribute,
  );
  if (current?.factId !== selected.factId) {
    throw new NativeAppProtocolError("conflict");
  }
  return current;
}

function publicProposal(proposal: HygieneProposal): unknown {
  const duplicateProof =
    proposal.action === "retract" ? proposal.duplicateProof : undefined;
  return {
    proposalId: proposal.proposalId,
    action: proposal.action,
    createdAt: proposal.createdAt,
    baseRevision: proposal.baseRevision,
    affectedFactIds:
      proposal.action === "merge"
        ? [proposal.sourceFactId, proposal.targetFactId]
        : duplicateProof === undefined
          ? [proposal.factId]
          : [duplicateProof.retracted.factId, duplicateProof.retained.factId],
    commitSupported: proposal.action !== "merge",
    ...(duplicateProof === undefined ? {} : { duplicateProof }),
    ...(proposal.action === "merge"
      ? { commitBlockCode: "merge-requires-atomic-ledger-command" }
      : {}),
  };
}

function publicPreview(preview: ProposalPreview): unknown {
  const { proposal, currentFacts, stale } = preview;
  const after =
    proposal.action === "correct" && currentFacts[0] !== undefined
      ? {
          kind: "correction",
          valueType: proposal.value.type,
          valuePreview: valuePreview(proposal.value),
          confidence: proposal.confidence ?? currentFacts[0].confidence,
          validAt:
            proposal.validAt === null
              ? null
              : (proposal.validAt ?? currentFacts[0].validAt ?? null),
        }
      : proposal.action === "retract"
        ? { kind: "retraction", reason: proposal.reason }
        : {
            kind: "merge",
            atomicLedgerCommandRequired: true,
            sourceFactId:
              proposal.action === "merge" ? proposal.sourceFactId : null,
            targetFactId:
              proposal.action === "merge" ? proposal.targetFactId : null,
          };
  return {
    ...(publicProposal(proposal) as Record<string, unknown>),
    stale,
    before: currentFacts.map((fact) =>
      factSummary(
        fact,
        fact.tombstone || fact.value === null ? "retracted" : "current",
      ),
    ),
    after,
    confirmationToken: proposal.confirmationToken,
  };
}

function compareMergeTarget(left: FactRecord, right: FactRecord): number {
  const authority = (value: FactRecord["authority"]): number =>
    value === "interactive"
      ? 3
      : value === "admin"
        ? 2
        : value === "connector"
          ? 1
          : 0;
  return (
    authority(right.authority) - authority(left.authority) ||
    right.chainSequence - left.chainSequence
  );
}

function logicalKey(fact: FactRecord): string {
  return JSON.stringify([fact.entityId, fact.path, fact.attribute]);
}

function isScopedExactDuplicate(
  retracted: FactRecord | undefined,
  retained: FactRecord | undefined,
): boolean {
  return (
    retracted !== undefined &&
    retained !== undefined &&
    retracted.factId !== retained.factId &&
    retracted.entityId === retained.entityId &&
    retracted.attribute === retained.attribute &&
    retracted.path !== retained.path &&
    retracted.value !== null &&
    retained.value !== null &&
    retracted.value.type === retained.value.type &&
    retracted.valueHash === retained.valueHash
  );
}

type WireFactStatus = "current" | "retracted" | "superseded";

function factSummary(fact: FactRecord, status: WireFactStatus) {
  const rendered = renderFactValue(fact.value);
  const preview = clip(rendered, 512);
  return {
    factId: clip(fact.factId, 512),
    entityId: clip(fact.entityId, 512),
    path: clip(fact.path, 512),
    attribute: clip(fact.attribute, 512),
    valueType: fact.value?.type ?? null,
    valueHash: fact.valueHash,
    valuePreview: preview,
    valuePreviewTruncated: preview !== rendered,
    authority: fact.authority,
    confidence: fact.confidence,
    validAt: fact.validAt ?? null,
    assertedAt: fact.assertedAt,
    provenanceKind: fact.provenance.kind,
    status,
    revision: fact.chainSequence,
  };
}

function factDetail(fact: FactRecord, status: WireFactStatus) {
  const encoded = JSON.stringify(fact.value);
  const valueTruncated = utf8Bytes(encoded) > 131_072;
  return {
    ...factSummary(fact, status),
    value: valueTruncated ? null : fact.value,
    valueTruncated,
  };
}

function provenanceSummary(fact: FactRecord) {
  return {
    factId: clip(fact.factId, 512),
    kind: fact.provenance.kind,
    sourceLabel:
      fact.provenance.kind === "promotion"
        ? "Reviewed promotion"
        : fact.provenance.kind === "session"
          ? "Session observation"
          : fact.provenance.kind === "connector"
            ? "Connector observation"
            : "Interactive edit",
    observedAt: fact.provenance.observedAt,
    parentFactId:
      fact.provenance.parentFactId === undefined
        ? null
        : clip(fact.provenance.parentFactId, 512),
    hasExternalReference:
      fact.provenance.externalId !== undefined ||
      fact.provenance.sourceRevision !== undefined,
  };
}

function searchItem(hit: ExactHit | SemanticHit, kind: "exact" | "semantic") {
  const exact = kind === "exact" ? (hit as ExactHit) : null;
  const semantic = kind === "semantic" ? (hit as SemanticHit) : null;
  return {
    documentId: clip(hit.document.documentId, 512),
    entityId:
      hit.document.entityId === undefined
        ? null
        : clip(hit.document.entityId, 512),
    title:
      hit.document.title === undefined ? null : clip(hit.document.title, 512),
    excerpt: clip(hit.document.excerpt, 512),
    excerptTruncated: hit.document.excerpt.length > 512,
    sourceKind: clip(hit.document.sourceKind, 128),
    provenance: hit.document.provenance.slice(0, 8).map((item) => ({
      kind: item.kind,
      observedAt: item.observedAt,
      parentFactId:
        item.parentFactId === undefined ? null : clip(item.parentFactId, 512),
    })),
    provenancePartial: hit.document.provenance.length > 8,
    matchKinds: [kind],
    exactRank: exact?.rank ?? null,
    lexicalScore: exact?.lexicalScore ?? null,
    semanticRank: semantic?.rank ?? null,
    semanticSimilarity: semantic?.similarity ?? null,
  };
}

function valuePreview(value: FactValue): string {
  return clip(renderFactValue(value), 512);
}

function renderFactValue(value: FactValue | null): string {
  if (value === null) return "";
  if (value.type === "string") return String(value.value);
  return JSON.stringify(value.value);
}

function clip(value: string, maximum: number): string {
  if (value.length <= maximum) return value;
  let clipped = value.slice(0, maximum);
  const final = clipped.charCodeAt(clipped.length - 1);
  if (final >= 0xd800 && final <= 0xdbff) clipped = clipped.slice(0, -1);
  return clipped;
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function requiredSafeId(value: JsonValue | unknown): string {
  if (
    typeof value !== "string" ||
    value.trim().length < 1 ||
    value.length > 512 ||
    value.includes("\u0000")
  ) {
    throw new NativeAppProtocolError("invalid_request");
  }
  return value;
}

function requiredToken(value: JsonValue | undefined): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{32,256}$/u.test(value)) {
    throw new NativeAppProtocolError("invalid_request");
  }
  return value;
}

function optionalString(value: JsonValue | undefined): string | undefined {
  return value === undefined ? undefined : requiredSafeId(value);
}

function optionalInteger(
  value: JsonValue | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < minimum ||
    (value as number) > maximum
  ) {
    throw new NativeAppProtocolError("invalid_request");
  }
  return value as number;
}

function optionalEnumArray<const T extends readonly string[]>(
  value: JsonValue | undefined,
  allowed: T,
): readonly T[number][] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > 16 ||
    value.some((item) => typeof item !== "string" || !allowed.includes(item))
  ) {
    throw new NativeAppProtocolError("invalid_request");
  }
  return Object.freeze([...new Set(value as T[number][])]);
}

function isRecord(
  value: JsonValue,
): value is { readonly [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function constantTimeEqual(left: string, right: string): boolean {
  const maximum = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < maximum; index += 1) {
    difference |=
      (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function safeRequestId(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const id = (value as Record<string, unknown>)["id"];
  return typeof id === "string" && /^[A-Za-z0-9._:-]{1,128}$/u.test(id)
    ? id
    : null;
}

function contractCode(
  code: string,
  retryable: boolean,
): NativeAppProtocolError {
  switch (code) {
    case "not_found":
      return new NativeAppProtocolError("not_found");
    case "conflict":
      return new NativeAppProtocolError("conflict");
    case "stale_precondition":
      return new NativeAppProtocolError("stale_precondition");
    case "temporarily_unavailable":
    case "rate_limited":
      return new NativeAppProtocolError("temporarily_unavailable", retryable);
    case "forbidden":
    case "invalid_request":
    case "quarantined":
    case "unauthenticated":
      return new NativeAppProtocolError("invalid_request");
    case "internal":
    default:
      return new NativeAppProtocolError("internal");
  }
}

function mapError(error: unknown): NativeAppProtocolError {
  if (error instanceof NativeAppProtocolError) return error;
  if (error instanceof ContractError) {
    return contractCode(error.error.code, error.error.retryable);
  }
  return new NativeAppProtocolError("internal");
}

function json(value: unknown): JsonValue {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError("Bridge result is not JSON");
  return JSON.parse(encoded) as JsonValue;
}
