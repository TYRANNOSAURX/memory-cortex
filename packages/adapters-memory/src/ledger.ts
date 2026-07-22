import type {
  FactRecord,
  JsonValue,
  LedgerCommandEnvelope,
  LedgerCommandResult,
  LedgerRead,
  LedgerReadResult,
  LedgerRow,
  LedgerScan,
  LedgerStore,
  MigrationPlan,
  MigrationResult,
  SingleWriter,
  SpaceContext,
} from "@memory-cortex/contracts";
import {
  LedgerCommandEnvelopeSchema,
  MigrationPlanSchema,
} from "@memory-cortex/contracts";
import {
  ledgerChainHashMaterial,
  ledgerPayloadHashMaterial,
} from "@memory-cortex/contracts";

import { hashJson, scopeKey } from "./shared.js";

export { hashJson } from "./shared.js";

interface LedgerState {
  readonly resourceNamespace: string;
  readonly rows: LedgerRow[];
  readonly facts: Map<string, FactRecord>;
  readonly currentFacts: Map<string, string>;
  readonly dedupeFingerprints: Map<string, string>;
  readonly commandResults: Map<
    string,
    { readonly fingerprint: string; readonly result: LedgerCommandResult }
  >;
  revision: string | null;
  sequence: number;
  chainHash: string | null;
}

type NamespacedResourceKind =
  | "audit"
  | "desired-work"
  | "fact"
  | "fact-uuid"
  | "revision"
  | "source-manifest";

const SPACE_RESOURCE_NAMESPACE_DOMAIN =
  "memory-cortex:space-resource-namespace:v1";

function createState(spaceId: string): LedgerState {
  return {
    resourceNamespace: spaceResourceNamespace(spaceId),
    rows: [],
    facts: new Map(),
    currentFacts: new Map(),
    dedupeFingerprints: new Map(),
    commandResults: new Map(),
    revision: null,
    sequence: 0,
    chainHash: null,
  };
}

function spaceResourceNamespace(spaceId: string): string {
  return hashJson({
    domain: SPACE_RESOURCE_NAMESPACE_DOMAIN,
    spaceId,
  }).slice("sha256:".length);
}

function resourceId(
  kind: NamespacedResourceKind,
  state: LedgerState,
  sequence: number,
): string {
  return `${kind}:${state.resourceNamespace}:${sequence}`;
}

function currentRevision(state: LedgerState): string {
  return state.revision ?? resourceId("revision", state, 0);
}

function revisionMatches(state: LedgerState, expected: string): boolean {
  return (
    expected === state.revision ||
    (state.revision !== null && expected === `revision:${state.sequence}`)
  );
}

function currentKey(entityId: string, path: string, attribute: string): string {
  return JSON.stringify([entityId, path, attribute]);
}

function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function rejected(
  envelope: LedgerCommandEnvelope,
  code: "conflict" | "not_found" | "invalid_request",
  message: string,
): LedgerCommandResult {
  return {
    protocolVersion: 1,
    status: "rejected",
    commandId: envelope.commandId,
    error: {
      protocolVersion: 1,
      code,
      message,
      retryable: false,
    },
  };
}

export class InMemoryLedgerStore implements LedgerStore {
  readonly #spaces = new Map<string, LedgerState>();
  #schemaVersion = 0;

  #state(space: SpaceContext): LedgerState {
    const key = scopeKey(space);
    const existing = this.#spaces.get(key);
    if (existing !== undefined) return existing;
    const created = createState(space.spaceId);
    this.#spaces.set(key, created);
    return created;
  }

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
        const factId = state.currentFacts.get(
          currentKey(operation.entityId, operation.path, operation.attribute),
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
          result:
            state.commandResults.get(operation.idempotencyKey) === undefined
              ? null
              : clone(
                  state.commandResults.get(operation.idempotencyKey)?.result ??
                    null,
                ),
        };
    }
  }

  async transact(
    space: SpaceContext,
    operation: {
      readonly type: "apply-command";
      readonly envelope: LedgerCommandEnvelope;
    },
  ): Promise<LedgerCommandResult> {
    const state = this.#state(space);
    const parsedEnvelope = LedgerCommandEnvelopeSchema.safeParse(
      operation.envelope,
    );
    if (!parsedEnvelope.success) {
      return {
        protocolVersion: 1,
        status: "rejected",
        commandId: "invalid-command",
        error: {
          protocolVersion: 1,
          code: "invalid_request",
          message: "Ledger command envelope is invalid",
          retryable: false,
        },
      };
    }
    const envelope = parsedEnvelope.data;
    const fingerprint = hashJson(asJson(envelope));
    const previous = state.commandResults.get(envelope.idempotencyKey);
    if (previous !== undefined) {
      if (previous.fingerprint !== fingerprint) {
        return rejected(
          envelope,
          "conflict",
          "Idempotency key was already used for a different command",
        );
      }
      if (
        previous.result.status !== "applied" &&
        previous.result.status !== "idempotent-replay"
      ) {
        return clone(previous.result);
      }
      const revision =
        previous.result.status === "applied" ||
        previous.result.status === "idempotent-replay"
          ? previous.result.revision
          : currentRevision(state);
      return {
        protocolVersion: 1,
        status: "idempotent-replay",
        commandId: envelope.commandId,
        revision,
      };
    }
    const command = envelope.command;
    if (command.type === "assert-fact" || command.type === "supersede-fact") {
      const existingResourceId = state.dedupeFingerprints.get(
        command.dedupeFingerprint,
      );
      if (existingResourceId !== undefined) {
        const duplicate: LedgerCommandResult = {
          protocolVersion: 1,
          status: "duplicate",
          commandId: envelope.commandId,
          revision: currentRevision(state),
          existingResourceId,
          dedupeFingerprint: command.dedupeFingerprint,
        };
        state.commandResults.set(envelope.idempotencyKey, {
          fingerprint,
          result: clone(duplicate),
        });
        return clone(duplicate);
      }
    }
    if (
      envelope.expectedRevision !== undefined &&
      !revisionMatches(state, envelope.expectedRevision)
    ) {
      const stale: LedgerCommandResult = {
        protocolVersion: 1,
        status: "stale-precondition",
        commandId: envelope.commandId,
        currentRevision: currentRevision(state),
      };
      state.commandResults.set(envelope.idempotencyKey, {
        fingerprint,
        result: clone(stale),
      });
      return clone(stale);
    }

    const generatedResourceIds: string[] = [];
    let rejection: LedgerCommandResult | undefined;

    if (command.type === "assert-fact" || command.type === "supersede-fact") {
      const key = currentKey(
        command.fact.entityId,
        command.fact.path,
        command.fact.attribute,
      );
      const currentId = state.currentFacts.get(key);
      if (command.type === "supersede-fact") {
        if (currentId === undefined || currentId !== command.currentFactId) {
          rejection = rejected(
            envelope,
            "conflict",
            "The fact to supersede is not the current fact",
          );
        }
      }
      if (rejection === undefined) {
        const sequence = state.sequence + 1;
        const factId = resourceId("fact", state, sequence);
        const valueHash = hashJson(asJson(command.fact.value));
        const recordWithoutChain = {
          factId,
          factUuid: resourceId("fact-uuid", state, sequence),
          entityId: command.fact.entityId,
          path: command.fact.path,
          attribute: command.fact.attribute,
          value: command.fact.value,
          valueHash,
          dedupeFingerprint: command.dedupeFingerprint,
          authority: space.authority,
          confidence: command.fact.confidence ?? 1,
          ...(command.fact.validAt === undefined
            ? {}
            : { validAt: command.fact.validAt }),
          assertedAt: envelope.issuedAt,
          provenance: command.provenance,
          ...(currentId === undefined ? {} : { replacesFactId: currentId }),
          tombstone: false,
          chainSequence: sequence,
        };
        const integrity = this.#nextIntegrity(
          state,
          "fact",
          asJson(recordWithoutChain),
        );
        const record: FactRecord = {
          ...recordWithoutChain,
          chainHash: integrity.chainHash,
        };
        this.#appendWithIntegrity(state, "fact", asJson(record), integrity);
        state.facts.set(factId, record);
        state.currentFacts.set(key, factId);
        state.dedupeFingerprints.set(command.dedupeFingerprint, factId);
        generatedResourceIds.push(factId);
      }
    } else if (command.type === "retract-fact") {
      const current = state.facts.get(command.currentFactId);
      const key =
        current === undefined
          ? undefined
          : currentKey(current.entityId, current.path, current.attribute);
      if (
        current === undefined ||
        key === undefined ||
        state.currentFacts.get(key) !== current.factId
      ) {
        rejection = rejected(
          envelope,
          "not_found",
          "The fact to retract is not current",
        );
      } else {
        const sequence = state.sequence + 1;
        const factId = resourceId("fact", state, sequence);
        const recordWithoutChain = {
          factId,
          factUuid: resourceId("fact-uuid", state, sequence),
          entityId: current.entityId,
          path: current.path,
          attribute: current.attribute,
          value: null,
          valueHash: hashJson(null),
          authority: space.authority,
          confidence: current.confidence,
          assertedAt: envelope.issuedAt,
          provenance: command.provenance,
          replacesFactId: current.factId,
          tombstone: true,
          chainSequence: sequence,
        };
        const integrity = this.#nextIntegrity(
          state,
          "fact",
          asJson(recordWithoutChain),
        );
        const record: FactRecord = {
          ...recordWithoutChain,
          chainHash: integrity.chainHash,
        };
        this.#appendWithIntegrity(state, "fact", asJson(record), integrity);
        state.facts.set(factId, record);
        state.currentFacts.set(key, factId);
        generatedResourceIds.push(factId);
      }
    } else if (command.type === "ingest-source-page") {
      const manifestId = resourceId(
        "source-manifest",
        state,
        state.sequence + 1,
      );
      const entries: {
        readonly kind: LedgerRow["kind"];
        readonly payload: JsonValue;
      }[] = [
        {
          kind: "source-manifest",
          payload: {
            manifestId,
            formatVersion: command.commit.formatVersion,
            connectorInstanceId: command.connectorInstanceId,
            candidateCheckpoint: asJson(command.commit.candidateCheckpoint),
            changes: asJson(command.commit.changes),
          },
        },
      ];
      generatedResourceIds.push(manifestId);
      for (const [index, change] of command.commit.changes.entries()) {
        if (change.type === "quarantined") {
          const auditId = resourceId(
            "audit",
            state,
            state.sequence + entries.length + 1,
          );
          entries.push({
            kind: "audit",
            payload: {
              auditId,
              action: "quarantine-source",
              connectorInstanceId: command.connectorInstanceId,
              sourceManifestId: manifestId,
              changeIndex: index,
              quarantine: asJson(change),
            },
          });
          generatedResourceIds.push(auditId);
        } else {
          const workId = resourceId(
            "desired-work",
            state,
            state.sequence + entries.length + 1,
          );
          entries.push({
            kind: "desired-work",
            payload: {
              workId,
              formatVersion: command.commit.formatVersion,
              connectorInstanceId: command.connectorInstanceId,
              sourceManifestId: manifestId,
              changeIndex: index,
              change: asJson(change),
            },
          });
          generatedResourceIds.push(workId);
        }
      }
      this.#appendBatch(state, entries);
    } else {
      const auditId = resourceId("audit", state, state.sequence + 1);
      this.#append(state, "audit", {
        auditId,
        action: "purge-source",
        connectorInstanceId: command.connectorInstanceId,
        externalId: command.externalId,
        reason: command.reason,
      });
      generatedResourceIds.push(auditId);
    }

    if (rejection !== undefined) {
      state.commandResults.set(envelope.idempotencyKey, {
        fingerprint,
        result: clone(rejection),
      });
      return clone(rejection);
    }
    const result: LedgerCommandResult = {
      protocolVersion: 1,
      status: "applied",
      commandId: envelope.commandId,
      revision: currentRevision(state),
      chainSequence: state.sequence,
      chainHash: state.chainHash ?? hashJson(null),
      generatedResourceIds,
    };
    state.commandResults.set(envelope.idempotencyKey, {
      fingerprint,
      result: clone(result),
    });
    return clone(result);
  }

  async *scan(
    space: SpaceContext,
    request: LedgerScan,
  ): AsyncIterable<LedgerRow> {
    const state = this.#state(space);
    const after = request.afterSequence ?? 0;
    let emitted = 0;
    for (const row of state.rows) {
      if (row.sequence <= after || emitted >= request.limit) continue;
      if (request.kinds !== undefined && !request.kinds.includes(row.kind)) {
        continue;
      }
      emitted += 1;
      yield structuredClone(row);
    }
  }

  async migrate(rawPlan: MigrationPlan): Promise<MigrationResult> {
    const plan = MigrationPlanSchema.parse(rawPlan);
    if (plan.fromVersion !== this.#schemaVersion) {
      throw new Error(
        `Migration starts at ${plan.fromVersion}, current version is ${this.#schemaVersion}`,
      );
    }
    if (plan.toVersion <= plan.fromVersion) {
      throw new Error("Migration target must advance the schema version");
    }
    this.#schemaVersion = plan.toVersion;
    return {
      fromVersion: plan.fromVersion,
      toVersion: plan.toVersion,
      appliedStepIds: plan.steps.map((step) => step.id),
    };
  }

  #nextIntegrity(
    state: LedgerState,
    kind: LedgerRow["kind"],
    payload: JsonValue,
  ): Pick<LedgerRow, "previousChainHash" | "payloadHash" | "chainHash"> {
    return rowIntegrity(state.chainHash, state.sequence + 1, kind, payload);
  }

  #append(
    state: LedgerState,
    kind: LedgerRow["kind"],
    payload: JsonValue,
  ): void {
    this.#appendWithIntegrity(
      state,
      kind,
      payload,
      this.#nextIntegrity(state, kind, payload),
    );
  }

  #appendWithIntegrity(
    state: LedgerState,
    kind: LedgerRow["kind"],
    payload: JsonValue,
    integrity: Pick<
      LedgerRow,
      "previousChainHash" | "payloadHash" | "chainHash"
    >,
  ): void {
    state.sequence += 1;
    state.chainHash = integrity.chainHash;
    state.revision = resourceId("revision", state, state.sequence);
    state.rows.push({
      sequence: state.sequence,
      kind,
      payload,
      ...integrity,
    });
  }

  #appendBatch(
    state: LedgerState,
    entries: readonly {
      readonly kind: LedgerRow["kind"];
      readonly payload: JsonValue;
    }[],
  ): void {
    let sequence = state.sequence;
    let chainHash = state.chainHash;
    const rows: LedgerRow[] = [];
    for (const entry of entries) {
      sequence += 1;
      const integrity = rowIntegrity(
        chainHash,
        sequence,
        entry.kind,
        entry.payload,
      );
      chainHash = integrity.chainHash;
      rows.push({
        sequence,
        kind: entry.kind,
        payload: entry.payload,
        ...integrity,
      });
    }
    if (rows.length === 0) return;
    state.rows.push(...rows);
    state.sequence = sequence;
    state.chainHash = chainHash;
    state.revision = resourceId("revision", state, sequence);
  }
}

function rowIntegrity(
  previousChainHash: string | null,
  sequence: number,
  kind: LedgerRow["kind"],
  payload: JsonValue,
): Pick<LedgerRow, "previousChainHash" | "payloadHash" | "chainHash"> {
  const payloadHash = hashJson(ledgerPayloadHashMaterial(kind, payload));
  const chainHash = hashJson(
    ledgerChainHashMaterial({
      previousChainHash,
      sequence,
      kind,
      payloadHash,
    }),
  );
  return { previousChainHash, payloadHash, chainHash };
}

export class InMemorySingleWriter implements SingleWriter {
  readonly #tails = new Map<string, Promise<void>>();

  constructor(private readonly ledger: LedgerStore) {}

  async submit(
    space: SpaceContext,
    envelope: LedgerCommandEnvelope,
  ): Promise<LedgerCommandResult> {
    const key = scopeKey(space);
    const prior = this.#tails.get(key) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior.then(() => current);
    this.#tails.set(key, tail);
    await prior;
    try {
      return await this.ledger.transact(space, {
        type: "apply-command",
        envelope,
      });
    } finally {
      release?.();
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    }
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
