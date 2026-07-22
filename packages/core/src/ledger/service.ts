import {
  ContractError,
  LedgerCommandEnvelopeSchema,
  LedgerCommandResultSchema,
  LedgerReadResultSchema,
  LedgerReadSchema,
  assertSpaceContext,
  type AssertFactRequest,
  type Clock,
  type CortexError,
  type FactRecord,
  type Hasher,
  type IdGenerator,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type LedgerRead,
  type LedgerReadResult,
  type LedgerStore,
  type Provenance,
  type SingleWriter,
  type SpaceContext,
} from "@memory-cortex/contracts";

import { LedgerCommandFactory } from "./command-factory.js";
import { fingerprintCandidateFact } from "./dedupe.js";
import type {
  ChainHead,
  CommandResultLookup,
  CommandOptions,
  FactCommandOutcome,
  ProvenanceTrail,
} from "./types.js";

export interface LedgerApplicationDependencies {
  readonly space: SpaceContext;
  readonly ledger: LedgerStore;
  readonly writer: SingleWriter;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly hasher: Hasher;
  readonly maxProvenanceDepth?: number;
}

export class LedgerApplicationService {
  readonly commands: LedgerCommandFactory;
  readonly #space: SpaceContext;
  readonly #ledger: LedgerStore;
  readonly #writer: SingleWriter;
  readonly #hasher: Hasher;
  readonly #clock: Clock;
  readonly #maxProvenanceDepth: number;

  constructor(dependencies: LedgerApplicationDependencies) {
    assertSpaceContext(dependencies.space);
    this.#space = dependencies.space;
    this.#ledger = dependencies.ledger;
    this.#writer = dependencies.writer;
    this.#hasher = dependencies.hasher;
    this.#clock = dependencies.clock;
    this.#maxProvenanceDepth = dependencies.maxProvenanceDepth ?? 64;
    if (!Number.isSafeInteger(this.#maxProvenanceDepth)) {
      throw new TypeError("maxProvenanceDepth must be a positive integer");
    }
    if (this.#maxProvenanceDepth <= 0) {
      throw new TypeError("maxProvenanceDepth must be a positive integer");
    }
    const commands = new LedgerCommandFactory(
      dependencies.clock,
      dependencies.ids,
      dependencies.hasher,
      dependencies.space.authority,
    );
    Object.freeze(commands);
    this.commands = commands;
  }

  /** Composition-bound identity check; callers cannot substitute a sibling space. */
  isBoundTo(space: SpaceContext): boolean {
    assertSpaceContext(space);
    return this.#space === space;
  }

  /** Submit an already-built envelope. Reuse this exact value after transport loss. */
  async submit(envelope: unknown): Promise<LedgerCommandResult> {
    const parsed = LedgerCommandEnvelopeSchema.safeParse(envelope);
    if (!parsed.success) {
      return this.#rejected(
        this.#commandId(envelope),
        "invalid_request",
        "Ledger command envelope is invalid",
      );
    }
    const authorization = this.#authorize(parsed.data);
    if (authorization !== null) return authorization;
    const fingerprintRejection = await this.#verifyDedupeFingerprint(
      parsed.data,
    );
    if (fingerprintRejection !== null) return fingerprintRejection;
    const promotionRejection = await this.#validatePromotion(parsed.data);
    if (promotionRejection !== null) return promotionRejection;
    const result = await this.#writer.submit(this.#space, parsed.data);
    const checked = LedgerCommandResultSchema.safeParse(result);
    if (!checked.success) {
      throw new TypeError("SingleWriter returned an invalid command result");
    }
    return checked.data;
  }

  async assertFact(
    fact: AssertFactRequest,
    provenance: Provenance,
    options: CommandOptions = {},
  ): Promise<FactCommandOutcome> {
    const preview = await this.commands.assertFact(fact, provenance, options);
    const authorization = this.#authorize(preview);
    if (authorization !== null) return authorization;

    const expectedRevision =
      options.expectedRevision ?? (await this.#chainRevision()) ?? undefined;
    const envelope = await this.commands.assertFact(fact, provenance, {
      ...options,
      commandId: preview.commandId,
      idempotencyKey: preview.idempotencyKey,
      issuedAt: preview.issuedAt,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
    });
    return this.submit(envelope);
  }

  async supersedeFact(
    currentFactId: string,
    fact: AssertFactRequest,
    provenance: Provenance,
    options: CommandOptions = {},
  ): Promise<FactCommandOutcome> {
    const preview = await this.commands.supersedeFact(
      currentFactId,
      fact,
      provenance,
      options,
    );
    const authorization = this.#authorize(preview);
    if (authorization !== null) return authorization;

    const selected = await this.#fact(currentFactId);
    if (selected === null) {
      return this.#rejected(
        preview.commandId,
        "not_found",
        "The current fact is unavailable",
      );
    }
    const current = await this.#currentFact(selected);
    if (current?.factId !== selected.factId) {
      return this.#rejected(
        preview.commandId,
        "conflict",
        "The fact to supersede is not current",
      );
    }
    if (!sameLogicalFact(selected, fact)) {
      return this.#rejected(
        preview.commandId,
        "invalid_request",
        "A superseding fact must keep the same entity, path, and attribute",
      );
    }
    const envelope = await this.commands.supersedeFact(
      currentFactId,
      fact,
      provenance,
      await this.#withObservedHead(options, preview),
    );
    return this.submit(envelope);
  }

  async retractFact(
    currentFactId: string,
    reason: string,
    provenance: Provenance,
    options: CommandOptions = {},
  ): Promise<LedgerCommandResult> {
    const preview = this.commands.retractFact(
      currentFactId,
      reason,
      provenance,
      options,
    );
    const authorization = this.#authorize(preview);
    if (authorization !== null) return authorization;
    const selected = await this.#fact(currentFactId);
    if (selected === null) {
      return this.#rejected(
        preview.commandId,
        "not_found",
        "The current fact is unavailable",
      );
    }
    const current = await this.#currentFact(selected);
    if (current?.factId !== selected.factId) {
      return this.#rejected(
        preview.commandId,
        "conflict",
        "The fact to retract is not current",
      );
    }
    const envelope = this.commands.retractFact(
      currentFactId,
      reason,
      provenance,
      await this.#withObservedHead(options, preview),
    );
    return this.submit(envelope);
  }

  async promoteFact(
    sourceFactId: string,
    options: CommandOptions = {},
  ): Promise<FactCommandOutcome> {
    const commandId = options.commandId ?? "promotion-request";
    if (
      this.#space.authority !== "interactive" ||
      !this.#space.capabilities.has("memory:promote") ||
      !this.#space.capabilities.has("memory:read") ||
      !this.#space.capabilities.has("memory:write")
    ) {
      return this.#rejected(
        commandId,
        "forbidden",
        "Interactive promotion capability is required",
      );
    }
    const source = await this.#fact(sourceFactId);
    if (source === null || source.tombstone || source.value === null) {
      return this.#rejected(
        commandId,
        "not_found",
        "The source fact is unavailable",
      );
    }
    const current = await this.#currentFact(source);
    if (current?.factId !== source.factId) {
      return this.#rejected(
        commandId,
        "conflict",
        "Only the current fact can be promoted",
      );
    }
    if (source.authority === "interactive") {
      return this.#rejected(
        commandId,
        "conflict",
        "The source fact is already interactive",
      );
    }
    if (
      source.authority !== "session-miner" &&
      source.authority !== "connector"
    ) {
      return this.#rejected(
        commandId,
        "forbidden",
        "Only lower-authority content facts can be promoted",
      );
    }
    const fact: AssertFactRequest = {
      entityId: source.entityId,
      path: source.path,
      attribute: source.attribute,
      value: source.value,
      confidence: source.confidence,
      ...(source.validAt === undefined ? {} : { validAt: source.validAt }),
    };
    const issuedAt = options.issuedAt ?? this.#clock.now().toISOString();
    const provenance: Provenance = {
      kind: "promotion",
      sourceId: `promotion:${source.factUuid}`,
      sourceRevision: source.valueHash,
      parentFactId: source.factId,
      observedAt: issuedAt,
    };
    const preview = await this.commands.supersedeFact(
      source.factId,
      fact,
      provenance,
      options,
    );
    const envelope = await this.commands.supersedeFact(
      source.factId,
      fact,
      provenance,
      await this.#withObservedHead(options, preview),
    );
    return this.submit(envelope);
  }

  async read(operation: LedgerRead): Promise<LedgerReadResult> {
    this.#requireRead();
    const checkedOperation = LedgerReadSchema.parse(operation);
    const result = await this.#ledger.read(this.#space, checkedOperation);
    const checkedResult = LedgerReadResultSchema.safeParse(result);
    if (!checkedResult.success) {
      throw new TypeError("LedgerStore returned an invalid read result");
    }
    return checkedResult.data;
  }

  async getFact(factId: string): Promise<FactRecord | null> {
    const result = await this.read({ type: "get-fact", factId });
    return result.type === "fact" ? result.fact : null;
  }

  async getCurrentFact(
    entityId: string,
    path: string,
    attribute: string,
  ): Promise<FactRecord | null> {
    const result = await this.read({
      type: "get-current-fact",
      entityId,
      path,
      attribute,
    });
    return result.type === "fact" ? result.fact : null;
  }

  async getChainHead(): Promise<ChainHead> {
    const result = await this.read({ type: "get-chain-head" });
    if (result.type !== "chain-head") {
      throw new TypeError("LedgerStore returned the wrong read result type");
    }
    return result;
  }

  async getCommandResult(idempotencyKey: string): Promise<CommandResultLookup> {
    const result = await this.read({
      type: "get-command-result",
      idempotencyKey,
    });
    if (result.type !== "command-result") {
      throw new TypeError("LedgerStore returned the wrong read result type");
    }
    return result;
  }

  async getProvenance(factId: string): Promise<ProvenanceTrail | null> {
    this.#requireRead();
    const root = await this.#fact(factId);
    if (root === null) return null;
    const ancestors: FactRecord[] = [];
    const seen = new Set([root.factId]);
    const pending = references(root);
    let complete = true;
    while (pending.length > 0) {
      if (ancestors.length >= this.#maxProvenanceDepth) {
        complete = false;
        break;
      }
      const nextId = pending.shift();
      if (nextId === undefined || seen.has(nextId)) continue;
      seen.add(nextId);
      const next = await this.#fact(nextId);
      if (next === null) {
        complete = false;
        continue;
      }
      ancestors.push(next);
      for (const reference of references(next)) {
        if (!seen.has(reference)) pending.push(reference);
      }
    }
    return { root, ancestors, complete };
  }

  async #verifyDedupeFingerprint(
    envelope: LedgerCommandEnvelope,
  ): Promise<LedgerCommandResult | null> {
    const command = envelope.command;
    if (command.type !== "assert-fact" && command.type !== "supersede-fact") {
      return null;
    }
    const expected = await fingerprintCandidateFact(this.#hasher, {
      fact: command.fact,
      provenance: command.provenance,
      authority: this.#space.authority,
    });
    if (expected === command.dedupeFingerprint) return null;
    return this.#rejected(
      envelope.commandId,
      "invalid_request",
      "Fact dedupe fingerprint does not match the ambient observation",
    );
  }

  async #validatePromotion(
    envelope: LedgerCommandEnvelope,
  ): Promise<LedgerCommandResult | null> {
    const command = envelope.command;
    if (
      (command.type !== "assert-fact" && command.type !== "supersede-fact") ||
      command.provenance.kind !== "promotion"
    ) {
      return null;
    }
    if (
      command.type !== "supersede-fact" ||
      command.provenance.parentFactId !== command.currentFactId
    ) {
      return this.#rejected(
        envelope.commandId,
        "invalid_request",
        "Promotion must supersede its recorded parent fact",
      );
    }
    const parent = await this.#fact(command.currentFactId);
    if (
      parent === null ||
      parent.tombstone ||
      parent.value === null ||
      (parent.authority !== "session-miner" && parent.authority !== "connector")
    ) {
      return this.#rejected(
        envelope.commandId,
        "not_found",
        "The promotion parent is unavailable",
      );
    }
    const current = await this.#currentFact(parent);
    const [parentValueHash, promotedValueHash] = await Promise.all([
      this.#hasher.digestJson(parent.value, "sha-256"),
      this.#hasher.digestJson(command.fact.value, "sha-256"),
    ]);
    if (
      current?.factId !== parent.factId ||
      !sameLogicalFact(parent, command.fact) ||
      parentValueHash !== promotedValueHash ||
      parent.confidence !== (command.fact.confidence ?? 1) ||
      parent.validAt !== command.fact.validAt
    ) {
      return this.#rejected(
        envelope.commandId,
        "conflict",
        "Promotion must preserve the current source observation",
      );
    }
    return null;
  }

  async #withObservedHead(
    options: CommandOptions,
    preview: LedgerCommandEnvelope,
  ): Promise<CommandOptions> {
    const revision =
      options.expectedRevision ?? (await this.#chainRevision()) ?? undefined;
    return {
      ...options,
      commandId: preview.commandId,
      idempotencyKey: preview.idempotencyKey,
      issuedAt: preview.issuedAt,
      ...(revision === undefined ? {} : { expectedRevision: revision }),
    };
  }

  async #fact(factId: string): Promise<FactRecord | null> {
    const result = await this.#ledger.read(this.#space, {
      type: "get-fact",
      factId,
    });
    return result.type === "fact" ? result.fact : null;
  }

  async #currentFact(
    fact: Pick<FactRecord, "entityId" | "path" | "attribute">,
  ): Promise<FactRecord | null> {
    const result = await this.#ledger.read(this.#space, {
      type: "get-current-fact",
      entityId: fact.entityId,
      path: fact.path,
      attribute: fact.attribute,
    });
    return result.type === "fact" ? result.fact : null;
  }

  async #chainRevision(): Promise<string | null> {
    const result = await this.#ledger.read(this.#space, {
      type: "get-chain-head",
    });
    return result.type === "chain-head" ? result.revision : null;
  }

  #authorize(envelope: LedgerCommandEnvelope): LedgerCommandResult | null {
    const command = envelope.command;
    if (
      command.type === "ingest-source-page" ||
      command.type === "purge-source"
    ) {
      return this.#space.capabilities.has("source:manage")
        ? null
        : this.#rejected(
            envelope.commandId,
            "forbidden",
            "Source management capability is required",
          );
    }
    if (!this.#space.capabilities.has("memory:write")) {
      return this.#rejected(
        envelope.commandId,
        "forbidden",
        "Memory write capability is required",
      );
    }
    if (this.#space.authority === "admin") {
      return this.#rejected(
        envelope.commandId,
        "forbidden",
        "Administrative authority cannot assert content",
      );
    }
    const provenance = command.provenance;
    if (provenance.kind === "promotion") {
      if (
        this.#space.authority !== "interactive" ||
        !this.#space.capabilities.has("memory:promote") ||
        !this.#space.capabilities.has("memory:read") ||
        provenance.parentFactId === undefined
      ) {
        return this.#rejected(
          envelope.commandId,
          "forbidden",
          "Interactive promotion capability and parent provenance are required",
        );
      }
      return null;
    }
    const expectedKind =
      this.#space.authority === "interactive"
        ? "interactive"
        : this.#space.authority === "session-miner"
          ? "session"
          : "connector";
    if (provenance.kind !== expectedKind) {
      return this.#rejected(
        envelope.commandId,
        "forbidden",
        "Provenance kind does not match ambient authority",
      );
    }
    return null;
  }

  #requireRead(): void {
    if (this.#space.capabilities.has("memory:read")) return;
    throw new ContractError(
      error("forbidden", "Memory read capability is required"),
    );
  }

  #rejected(
    commandId: string,
    code: CortexError["code"],
    message: string,
  ): LedgerCommandResult {
    return {
      protocolVersion: 1,
      status: "rejected",
      commandId,
      error: error(code, message),
    };
  }

  #commandId(value: unknown): string {
    if (
      typeof value === "object" &&
      value !== null &&
      "commandId" in value &&
      typeof value.commandId === "string" &&
      value.commandId.trim().length > 0 &&
      value.commandId.length <= 512
    ) {
      return value.commandId;
    }
    return "invalid-command";
  }
}

function sameLogicalFact(
  current: FactRecord,
  replacement: AssertFactRequest,
): boolean {
  return (
    current.entityId === replacement.entityId &&
    current.path === replacement.path &&
    current.attribute === replacement.attribute
  );
}

function references(fact: FactRecord): string[] {
  const result: string[] = [];
  if (fact.replacesFactId !== undefined) result.push(fact.replacesFactId);
  const parent = fact.provenance.parentFactId;
  if (parent !== undefined && parent !== fact.replacesFactId)
    result.push(parent);
  return result;
}

function error(code: CortexError["code"], message: string): CortexError {
  return {
    protocolVersion: 1,
    code,
    message,
    retryable: false,
  };
}
