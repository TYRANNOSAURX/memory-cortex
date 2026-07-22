import { describe, expect, it } from "vitest";

import {
  ContractError,
  createSpaceContext,
  ledgerChainHashMaterial,
  ledgerPayloadHashMaterial,
  type AssertFactRequest,
  type Capability,
  type Clock,
  type FactRecord,
  type Hasher,
  type IdGenerator,
  type IncrementalHasher,
  type JsonValue,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type LedgerRead,
  type LedgerReadResult,
  type LedgerRow,
  type LedgerScan,
  type LedgerStore,
  type LedgerTransaction,
  type MigrationPlan,
  type MigrationResult,
  type Provenance,
  type SingleWriter,
  type SpaceContext,
} from "@memory-cortex/contracts";

import {
  LedgerApplicationService,
  type LedgerApplicationDependencies,
} from "../src/index.js";

const NOW = "2031-02-03T04:05:06.000Z";

class FixedClock implements Clock {
  now(): Date {
    return new Date(NOW);
  }

  async sleep(): Promise<void> {}
}

class SequenceIds implements IdGenerator {
  static #next = 0;

  generate(kind: string): string {
    SequenceIds.#next += 1;
    return `${kind}:${SequenceIds.#next}`;
  }
}

class StableHasher implements Hasher {
  create(): IncrementalHasher {
    const chunks: number[] = [];
    return {
      update(chunk: Uint8Array): void {
        chunks.push(...chunk);
      },
      async digest(): Promise<string> {
        return checksum(chunks);
      },
    };
  }

  async digestJson(value: JsonValue): Promise<string> {
    return checksum(canonical(value));
  }
}

interface SyntheticState {
  readonly facts: Map<string, FactRecord>;
  readonly current: Map<string, string>;
  readonly commandResults: Map<
    string,
    { readonly fingerprint: string; readonly result: LedgerCommandResult }
  >;
  readonly rows: LedgerRow[];
  readonly dedupeFingerprints: Map<string, string>;
  sequence: number;
  revision: string | null;
  chainHash: string | null;
}

class SyntheticLedger implements LedgerStore, SingleWriter {
  readonly #spaces = new Map<string, SyntheticState>();
  readonly #tails = new Map<string, Promise<void>>();

  async read(
    space: SpaceContext,
    operation: LedgerRead,
  ): Promise<LedgerReadResult> {
    const state = this.#state(space);
    switch (operation.type) {
      case "get-fact":
        return {
          type: "fact",
          fact: clone(state.facts.get(operation.factId) ?? null),
        };
      case "get-current-fact": {
        const factId = state.current.get(
          logicalKey(operation.entityId, operation.path, operation.attribute),
        );
        return {
          type: "fact",
          fact:
            factId === undefined
              ? null
              : clone(state.facts.get(factId) ?? null),
        };
      }
      case "get-chain-head":
        return {
          type: "chain-head",
          revision: state.revision,
          sequence: state.sequence,
          hash: state.chainHash,
        };
      case "get-command-result":
        return {
          type: "command-result",
          result: clone(
            state.commandResults.get(operation.idempotencyKey)?.result ?? null,
          ),
        };
    }
  }

  async transact(
    space: SpaceContext,
    operation: LedgerTransaction,
  ): Promise<LedgerCommandResult> {
    return this.#apply(space, operation.envelope);
  }

  async submit(
    space: SpaceContext,
    envelope: LedgerCommandEnvelope,
  ): Promise<LedgerCommandResult> {
    const key = space.spaceId;
    const prior = this.#tails.get(key) ?? Promise.resolve();
    let release = (): void => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior.then(() => current);
    this.#tails.set(key, tail);
    await prior;
    try {
      return this.#apply(space, envelope);
    } finally {
      release();
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    }
  }

  async *scan(
    space: SpaceContext,
    request: LedgerScan,
  ): AsyncIterable<LedgerRow> {
    let emitted = 0;
    for (const row of this.#state(space).rows) {
      if (row.sequence <= (request.afterSequence ?? 0)) continue;
      if (request.kinds !== undefined && !request.kinds.includes(row.kind)) {
        continue;
      }
      if (emitted >= request.limit) break;
      emitted += 1;
      yield clone(row);
    }
  }

  async migrate(plan: MigrationPlan): Promise<MigrationResult> {
    return {
      fromVersion: plan.fromVersion,
      toVersion: plan.toVersion,
      appliedStepIds: plan.steps.map((step) => step.id),
    };
  }

  #apply(
    space: SpaceContext,
    envelope: LedgerCommandEnvelope,
  ): LedgerCommandResult {
    const state = this.#state(space);
    const fingerprint = canonical(asJson(envelope));
    const previous = state.commandResults.get(envelope.idempotencyKey);
    if (previous !== undefined) {
      if (previous.fingerprint !== fingerprint) {
        return rejected(
          envelope.commandId,
          "conflict",
          "Idempotency collision",
        );
      }
      if (previous.result.status !== "applied") return previous.result;
      return {
        protocolVersion: 1,
        status: "idempotent-replay",
        commandId: envelope.commandId,
        revision: previous.result.revision,
      };
    }
    if (
      envelope.expectedRevision !== undefined &&
      envelope.expectedRevision !== state.revision
    ) {
      const result: LedgerCommandResult = {
        protocolVersion: 1,
        status: "stale-precondition",
        commandId: envelope.commandId,
        currentRevision: state.revision ?? "revision:0",
      };
      state.commandResults.set(envelope.idempotencyKey, {
        fingerprint,
        result,
      });
      return result;
    }

    const command = envelope.command;
    if (command.type === "assert-fact" || command.type === "supersede-fact") {
      const existingResourceId = state.dedupeFingerprints.get(
        command.dedupeFingerprint,
      );
      if (existingResourceId !== undefined) {
        const result: LedgerCommandResult = {
          protocolVersion: 1,
          status: "duplicate",
          commandId: envelope.commandId,
          revision: state.revision ?? "revision:0",
          existingResourceId,
          dedupeFingerprint: command.dedupeFingerprint,
        };
        state.commandResults.set(envelope.idempotencyKey, {
          fingerprint,
          result,
        });
        return result;
      }
    }
    if (
      command.type !== "assert-fact" &&
      command.type !== "supersede-fact" &&
      command.type !== "retract-fact"
    ) {
      return rejected(
        envelope.commandId,
        "invalid_request",
        "Unsupported fake command",
      );
    }

    let record: FactRecord;
    if (command.type === "retract-fact") {
      const current = state.facts.get(command.currentFactId);
      if (
        current === undefined ||
        state.current.get(
          logicalKey(current.entityId, current.path, current.attribute),
        ) !== current.factId
      ) {
        return rejected(envelope.commandId, "not_found", "Fact is not current");
      }
      record = this.#record(
        space,
        state,
        envelope,
        current,
        null,
        current.confidence,
        command.provenance,
        true,
      );
    } else {
      const key = logicalKey(
        command.fact.entityId,
        command.fact.path,
        command.fact.attribute,
      );
      const currentId = state.current.get(key);
      if (
        command.type === "supersede-fact" &&
        currentId !== command.currentFactId
      ) {
        return rejected(envelope.commandId, "conflict", "Fact is not current");
      }
      const current =
        currentId === undefined ? undefined : state.facts.get(currentId);
      record = this.#record(
        space,
        state,
        envelope,
        command.fact,
        command.fact.value,
        command.fact.confidence ?? 1,
        command.provenance,
        false,
        current,
      );
    }

    const previousChainHash = state.chainHash;
    state.sequence += 1;
    state.revision = `revision:${state.sequence}`;
    state.chainHash = record.chainHash;
    state.facts.set(record.factId, record);
    if (command.type === "assert-fact" || command.type === "supersede-fact") {
      state.dedupeFingerprints.set(command.dedupeFingerprint, record.factId);
    }
    state.current.set(
      logicalKey(record.entityId, record.path, record.attribute),
      record.factId,
    );
    state.rows.push({
      sequence: state.sequence,
      kind: "fact",
      payload: asJson(record),
      previousChainHash,
      payloadHash: checksum(
        canonical(ledgerPayloadHashMaterial("fact", asJson(record))),
      ),
      chainHash: record.chainHash,
    });
    const result: LedgerCommandResult = {
      protocolVersion: 1,
      status: "applied",
      commandId: envelope.commandId,
      revision: state.revision,
      chainSequence: state.sequence,
      chainHash: state.chainHash,
      generatedResourceIds: [record.factId],
    };
    state.commandResults.set(envelope.idempotencyKey, { fingerprint, result });
    return result;
  }

  #record(
    space: SpaceContext,
    state: SyntheticState,
    envelope: LedgerCommandEnvelope,
    source: AssertFactRequest | FactRecord,
    value: AssertFactRequest["value"] | null,
    confidence: number,
    provenance: Provenance,
    tombstone: boolean,
    replaced?: FactRecord,
  ): FactRecord {
    const sequence = state.sequence + 1;
    const current =
      replaced ??
      ("factId" in source
        ? source
        : (() => {
            const id = state.current.get(
              logicalKey(source.entityId, source.path, source.attribute),
            );
            return id === undefined ? undefined : state.facts.get(id);
          })());
    const recordWithoutChain = {
      factId: `${space.spaceId}:fact:${sequence}`,
      factUuid: `${space.spaceId}:uuid:${sequence}`,
      entityId: source.entityId,
      path: source.path,
      attribute: source.attribute,
      value,
      valueHash: checksum(canonical(value)),
      ...("dedupeFingerprint" in envelope.command
        ? { dedupeFingerprint: envelope.command.dedupeFingerprint }
        : {}),
      authority: space.authority,
      confidence,
      ...(source.validAt === undefined ? {} : { validAt: source.validAt }),
      assertedAt: envelope.issuedAt,
      provenance,
      ...(current === undefined ? {} : { replacesFactId: current.factId }),
      tombstone,
      chainSequence: sequence,
    };
    const payloadHash = checksum(canonical(asJson(recordWithoutChain)));
    return {
      ...recordWithoutChain,
      chainHash: checksum(
        canonical(
          ledgerChainHashMaterial({
            previousChainHash: state.chainHash,
            sequence,
            kind: "fact",
            payloadHash,
          }),
        ),
      ),
    };
  }

  #state(space: SpaceContext): SyntheticState {
    const existing = this.#spaces.get(space.spaceId);
    if (existing !== undefined) return existing;
    const created: SyntheticState = {
      facts: new Map(),
      current: new Map(),
      commandResults: new Map(),
      rows: [],
      dedupeFingerprints: new Map(),
      sequence: 0,
      revision: null,
      chainHash: null,
    };
    this.#spaces.set(space.spaceId, created);
    return created;
  }
}

function service(
  ledger: SyntheticLedger,
  space: SpaceContext,
): LedgerApplicationService {
  const dependencies: LedgerApplicationDependencies = {
    space,
    ledger,
    writer: ledger,
    clock: new FixedClock(),
    ids: new SequenceIds(),
    hasher: new StableHasher(),
  };
  return new LedgerApplicationService(dependencies);
}

function space(
  spaceId: string,
  authority:
    "interactive" | "session-miner" | "connector" | "admin" = "interactive",
  capabilities: readonly Capability[] = ["memory:read", "memory:write"],
): SpaceContext {
  return createSpaceContext({
    spaceId,
    principalId: `${spaceId}:${authority}`,
    authority,
    capabilities,
  });
}

function fact(value: string): AssertFactRequest {
  return {
    entityId: "entity-one",
    path: "/profile",
    attribute: "label",
    value: { type: "string", value },
  };
}

function provenance(
  sourceRevision: string,
  overrides: Partial<Provenance> = {},
): Provenance {
  return {
    kind: "interactive",
    sourceId: "synthetic-source",
    sourceRevision,
    observedAt: NOW,
    ...overrides,
  };
}

describe("portable ledger application service", () => {
  it("constructs frozen wire commands and preserves exact idempotent retries", async () => {
    const ledger = new SyntheticLedger();
    const app = service(ledger, space("space-idempotency"));
    const envelope = await app.commands.assertFact(
      fact("value"),
      provenance("revision-one"),
      { commandId: "command-fixed", idempotencyKey: "request-fixed" },
    );

    expect(Object.isFrozen(envelope)).toBe(true);
    expect(Object.isFrozen(envelope.command)).toBe(true);
    expect((await app.submit(envelope)).status).toBe("applied");
    expect((await app.submit(envelope)).status).toBe("idempotent-replay");
    const lookup = await app.getCommandResult("request-fixed");
    expect(lookup.result?.status).toBe("applied");
    const collision = await app.commands.assertFact(
      fact("different"),
      provenance("revision-two"),
      { commandId: "command-other", idempotencyKey: "request-fixed" },
    );
    const rejectedResult = await app.submit(collision);
    expect(rejectedResult.status).toBe("rejected");
    if (rejectedResult.status === "rejected") {
      expect(rejectedResult.error.code).toBe("conflict");
    }
  });

  it("serializes concurrent optimistic updates without forking the chain", async () => {
    const ledger = new SyntheticLedger();
    const app = service(ledger, space("space-race"));
    const initial = await app.assertFact(
      fact("base"),
      provenance("revision-base"),
    );
    expect(initial.status).toBe("applied");
    if (initial.status !== "applied") return;
    const currentFactId = initial.generatedResourceIds[0]!;

    const [left, right] = await Promise.all([
      app.supersedeFact(
        currentFactId,
        fact("left"),
        provenance("revision-left"),
      ),
      app.supersedeFact(
        currentFactId,
        fact("right"),
        provenance("revision-right"),
      ),
    ]);

    expect([left.status, right.status].sort()).toEqual([
      "applied",
      "stale-precondition",
    ]);
    const head = await app.getChainHead();
    expect(head).toMatchObject({ type: "chain-head", sequence: 2 });
  });

  it("uses the writer's historical fingerprint index for concurrent first writes", async () => {
    const ledger = new SyntheticLedger();
    const app = service(ledger, space("space-first-write"));
    const [left, right] = await Promise.all([
      app.assertFact(fact("one observation"), provenance("revision-shared")),
      app.assertFact(fact("one observation"), provenance("revision-shared")),
    ]);

    expect([left.status, right.status].sort()).toEqual([
      "applied",
      "duplicate",
    ]);
    const head = await app.read({ type: "get-chain-head" });
    expect(head).toMatchObject({ type: "chain-head", sequence: 1 });
  });

  it("dedupes one source revision but preserves equal values from new observations", async () => {
    const ledger = new SyntheticLedger();
    const app = service(ledger, space("space-dedupe"));
    expect(
      (await app.assertFact(fact("same"), provenance("revision-one"))).status,
    ).toBe("applied");

    const retry = await app.assertFact(
      fact("same"),
      provenance("revision-one", { observedAt: "2031-03-04T00:00:00.000Z" }),
    );
    expect(retry.status).toBe("duplicate");

    const legitimate = await app.assertFact(
      fact("same"),
      provenance("revision-two"),
    );
    expect(legitimate.status).toBe("applied");
    const head = await app.read({ type: "get-chain-head" });
    expect(head).toMatchObject({ type: "chain-head", sequence: 2 });
  });

  it("finds a repeated historical observation after the logical head changes", async () => {
    const ledger = new SyntheticLedger();
    const app = service(ledger, space("space-historical-dedupe"));
    const first = await app.assertFact(
      fact("first"),
      provenance("revision-one"),
    );
    expect(first.status).toBe("applied");
    const second = await app.assertFact(
      fact("second"),
      provenance("revision-two"),
    );
    expect(second.status).toBe("applied");

    const repeated = await app.assertFact(
      fact("first"),
      provenance("revision-one"),
    );
    expect(repeated.status).toBe("duplicate");
    if (repeated.status === "duplicate" && first.status === "applied") {
      expect(repeated.existingResourceId).toBe(first.generatedResourceIds[0]);
    }
    const head = await app.read({ type: "get-chain-head" });
    expect(head).toMatchObject({ type: "chain-head", sequence: 2 });
  });

  it("rejects a caller-supplied fingerprint that does not match ambient authority", async () => {
    const ledger = new SyntheticLedger();
    const app = service(ledger, space("space-fingerprint-tamper"));
    const valid = await app.commands.assertFact(
      fact("value"),
      provenance("revision-one"),
    );
    const tampered = structuredClone(valid);
    if (
      tampered.command.type !== "assert-fact" &&
      tampered.command.type !== "supersede-fact"
    ) {
      throw new Error("Expected fact command");
    }
    tampered.command.dedupeFingerprint = "sha256:00000000";

    const result = await app.submit(tampered);
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") {
      expect(result.error.code).toBe("invalid_request");
    }
    const head = await app.read({ type: "get-chain-head" });
    expect(head).toMatchObject({ type: "chain-head", sequence: 0 });
  });

  it("rejects cross-space replacement without revealing the foreign fact", async () => {
    const ledger = new SyntheticLedger();
    const left = service(ledger, space("space-left"));
    const right = service(ledger, space("space-right"));
    const created = await left.assertFact(
      fact("left-only"),
      provenance("revision-left"),
    );
    expect(created.status).toBe("applied");
    if (created.status !== "applied") return;

    const misuse = await right.supersedeFact(
      created.generatedResourceIds[0]!,
      fact("stolen"),
      provenance("revision-misuse"),
    );
    expect(misuse.status).toBe("rejected");
    if (misuse.status === "rejected") {
      expect(misuse.error.code).toBe("not_found");
    }
    const rightHead = await right.read({ type: "get-chain-head" });
    expect(rightHead).toMatchObject({ type: "chain-head", sequence: 0 });
  });

  it("enforces ambient authority and promotes lower-authority facts with lineage", async () => {
    const ledger = new SyntheticLedger();
    const connector = service(
      ledger,
      space("space-trust", "connector", ["memory:read", "memory:write"]),
    );
    const source = await connector.assertFact(
      fact("observed"),
      provenance("revision-source", { kind: "connector" }),
    );
    expect(source.status).toBe("applied");
    if (source.status !== "applied") return;

    const interactive = service(
      ledger,
      space("space-trust", "interactive", [
        "memory:read",
        "memory:write",
        "memory:promote",
      ]),
    );
    const forgedPromotion = await interactive.commands.assertFact(
      fact("observed"),
      provenance("revision-source", {
        kind: "promotion",
        parentFactId: source.generatedResourceIds[0],
      }),
    );
    const forgedResult = await interactive.submit(forgedPromotion);
    expect(forgedResult.status).toBe("rejected");
    if (forgedResult.status === "rejected") {
      expect(forgedResult.error.code).toBe("invalid_request");
    }

    const promoted = await interactive.promoteFact(
      source.generatedResourceIds[0]!,
    );
    expect(promoted.status).toBe("applied");
    if (promoted.status !== "applied") return;
    const promotedFact = await interactive.getFact(
      promoted.generatedResourceIds[0]!,
    );
    expect(promotedFact).toMatchObject({
      authority: "interactive",
      provenance: {
        kind: "promotion",
        parentFactId: source.generatedResourceIds[0],
      },
    });
    const trail = await interactive.getProvenance(promotedFact!.factId);
    expect(trail?.complete).toBe(true);
    expect(trail?.ancestors.map((entry) => entry.factId)).toEqual([
      source.generatedResourceIds[0],
    ]);

    const mismatched = await connector.assertFact(
      fact("forged"),
      provenance("revision-forged"),
    );
    expect(mismatched.status).toBe("rejected");
    if (mismatched.status === "rejected") {
      expect(mismatched.error.code).toBe("forbidden");
    }
  });

  it("uses typed forbidden outcomes for writes and typed errors for reads", async () => {
    const ledger = new SyntheticLedger();
    const noAccess = service(
      ledger,
      space("space-no-access", "interactive", []),
    );
    const write = await noAccess.assertFact(
      fact("blocked"),
      provenance("revision-blocked"),
    );
    expect(write.status).toBe("rejected");
    if (write.status === "rejected") expect(write.error.code).toBe("forbidden");
    await expect(noAccess.getFact("some-fact")).rejects.toBeInstanceOf(
      ContractError,
    );

    const admin = service(
      ledger,
      space("space-admin", "admin", ["memory:read", "memory:write"]),
    );
    const adminWrite = await admin.assertFact(
      fact("blocked"),
      provenance("revision-admin", { kind: "interactive" }),
    );
    expect(adminWrite.status).toBe("rejected");
  });
});

function rejected(
  commandId: string,
  code: "conflict" | "not_found" | "invalid_request",
  message: string,
): LedgerCommandResult {
  return {
    protocolVersion: 1,
    status: "rejected",
    commandId,
    error: { protocolVersion: 1, code, message, retryable: false },
  };
}

function logicalKey(entityId: string, path: string, attribute: string): string {
  return JSON.stringify([entityId, path, attribute]);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function checksum(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  let hash = 2_166_136_261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return `sha256:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`)
    .join(",")}}`;
}
