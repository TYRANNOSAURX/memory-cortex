import {
  FactRecordSchema,
  HashSchema,
  JsonValueSchema,
  LedgerCommandEnvelopeSchema,
  LedgerCommandResultSchema,
  LedgerRowSchema,
  assertSpaceContext,
  ledgerChainHashMaterial,
  ledgerPayloadHashMaterial,
  type FactRecord,
  type Hasher,
  type JsonValue,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type LedgerRow,
  type SpaceContext,
} from "@memory-cortex/contracts";

import { ledgerEnvelopeHashMaterial } from "../ingest/replay-identity.js";

export interface PortableLedgerChainHead {
  readonly revision: string | null;
  readonly sequence: number;
  readonly hash: string | null;
}

export interface PortableLedgerStoredCommand {
  readonly envelopeHash: string;
  readonly result: LedgerCommandResult;
}

/** Provider-loaded, transactionally consistent state needed by one command. */
export interface PortableLedgerCommandSnapshot {
  readonly head: PortableLedgerChainHead;
  readonly previousCommand: PortableLedgerStoredCommand | null;
  readonly duplicateResourceId: string | null;
  readonly logicalCurrentFact: FactRecord | null;
  readonly selectedFact: FactRecord | null;
  readonly selectedFactIsCurrent: boolean;
}

export interface PortableLedgerCurrentFactMutation {
  readonly entityId: string;
  readonly path: string;
  readonly attribute: string;
  readonly factId: string;
}

export interface PortableLedgerCommandResultMutation {
  readonly idempotencyKey: string;
  readonly commandId: string;
  readonly envelopeHash: string;
  readonly result: LedgerCommandResult;
}

export interface PortableLedgerMutationPlan {
  readonly expectedHead: PortableLedgerChainHead;
  readonly nextHead: PortableLedgerChainHead;
  readonly rows: readonly LedgerRow[];
  readonly facts: readonly FactRecord[];
  readonly currentFacts: readonly PortableLedgerCurrentFactMutation[];
  readonly commandResult: PortableLedgerCommandResultMutation;
}

export interface PortableLedgerExecution {
  readonly envelopeHash: string;
  readonly result: LedgerCommandResult;
  /** Null for exact replay and idempotency-key collision. */
  readonly mutation: PortableLedgerMutationPlan | null;
}

export class PortableLedgerExecutionError extends Error {
  constructor() {
    super("Portable ledger execution failed");
    this.name = "PortableLedgerExecutionError";
  }
}

interface PendingRow {
  readonly kind: LedgerRow["kind"];
  readonly payload: JsonValue;
}

type PortableLedgerResourceKind =
  | "audit"
  | "desired-work"
  | "fact"
  | "fact-uuid"
  | "revision"
  | "source-manifest";

const SPACE_RESOURCE_NAMESPACE_DOMAIN =
  "memory-cortex:space-resource-namespace:v1";
const SHA256_PATTERN = /^sha256:([0-9a-f]{64})$/iu;
const DECIMAL_SEQUENCE_PATTERN = /^(?:0|[1-9][0-9]*)$/u;

/**
 * Provider-neutral ledger state transition engine. It owns command outcomes,
 * identifiers, hash-chain material, dedupe, current-head, tombstone, and
 * sanitized-ingest semantics. Provider adapters only load its snapshot and
 * atomically persist the returned plan.
 */
export class PortableLedgerCommandExecutor {
  constructor(private readonly hasher: Pick<Hasher, "digestJson">) {}

  async execute(
    space: SpaceContext,
    rawEnvelope: LedgerCommandEnvelope,
    rawSnapshot: PortableLedgerCommandSnapshot,
  ): Promise<PortableLedgerExecution> {
    try {
      assertSpaceContext(space);
      const parsedEnvelope = LedgerCommandEnvelopeSchema.safeParse(rawEnvelope);
      if (!parsedEnvelope.success) {
        return Object.freeze({
          envelopeHash: "sha256:invalid-command",
          result: invalidEnvelopeResult(),
          mutation: null,
        });
      }
      const envelope = parsedEnvelope.data;
      const namespace = await this.#spaceNamespace(space);
      const snapshot = parseSnapshot(rawSnapshot, namespace);
      const envelopeHash = await this.#digest(
        ledgerEnvelopeHashMaterial(envelope),
      );
      const replay = priorOutcome(envelope, envelopeHash, snapshot, namespace);
      if (replay !== null) return replay;

      const command = envelope.command;
      if (
        (command.type === "assert-fact" || command.type === "supersede-fact") &&
        snapshot.duplicateResourceId !== null
      ) {
        return this.#nonApplied(envelope, envelopeHash, snapshot, {
          protocolVersion: 1,
          status: "duplicate",
          commandId: envelope.commandId,
          revision: currentRevision(snapshot.head, namespace),
          existingResourceId: snapshot.duplicateResourceId,
          dedupeFingerprint: command.dedupeFingerprint,
        });
      }
      if (
        envelope.expectedRevision !== undefined &&
        !revisionMatches(
          envelope.expectedRevision,
          snapshot.head.revision,
          namespace,
        )
      ) {
        return this.#nonApplied(envelope, envelopeHash, snapshot, {
          protocolVersion: 1,
          status: "stale-precondition",
          commandId: envelope.commandId,
          currentRevision: currentRevision(snapshot.head, namespace),
        });
      }

      const generatedResourceIds: string[] = [];
      const pending: PendingRow[] = [];
      const facts: FactRecord[] = [];
      const currentFacts: PortableLedgerCurrentFactMutation[] = [];
      let rejection: LedgerCommandResult | null = null;

      if (command.type === "assert-fact" || command.type === "supersede-fact") {
        const current = snapshot.logicalCurrentFact;
        if (
          command.type === "supersede-fact" &&
          current?.factId !== command.currentFactId
        ) {
          rejection = rejected(
            envelope,
            "conflict",
            "The fact to supersede is not the current fact",
          );
        } else {
          const sequence = snapshot.head.sequence + 1;
          const factId = resourceId("fact", namespace, sequence);
          const record = await this.#factRecord({
            space,
            namespace,
            envelope,
            sequence,
            previousChainHash: snapshot.head.hash,
            factId,
            entityId: command.fact.entityId,
            path: command.fact.path,
            attribute: command.fact.attribute,
            value: asJson(command.fact.value),
            dedupeFingerprint: command.dedupeFingerprint,
            confidence: command.fact.confidence ?? 1,
            ...(command.fact.validAt === undefined
              ? {}
              : { validAt: command.fact.validAt }),
            provenance: asJson(command.provenance),
            ...(current === null ? {} : { replacesFactId: current.factId }),
            tombstone: false,
          });
          facts.push(record.fact);
          pending.push({ kind: "fact", payload: asJson(record.fact) });
          currentFacts.push({
            entityId: record.fact.entityId,
            path: record.fact.path,
            attribute: record.fact.attribute,
            factId,
          });
          generatedResourceIds.push(factId);
        }
      } else if (command.type === "retract-fact") {
        const current = snapshot.selectedFact;
        if (current === null || !snapshot.selectedFactIsCurrent) {
          rejection = rejected(
            envelope,
            "not_found",
            "The fact to retract is not current",
          );
        } else {
          const sequence = snapshot.head.sequence + 1;
          const factId = resourceId("fact", namespace, sequence);
          const record = await this.#factRecord({
            space,
            namespace,
            envelope,
            sequence,
            previousChainHash: snapshot.head.hash,
            factId,
            entityId: current.entityId,
            path: current.path,
            attribute: current.attribute,
            value: null,
            confidence: current.confidence,
            provenance: asJson(command.provenance),
            replacesFactId: current.factId,
            tombstone: true,
          });
          facts.push(record.fact);
          pending.push({ kind: "fact", payload: asJson(record.fact) });
          currentFacts.push({
            entityId: record.fact.entityId,
            path: record.fact.path,
            attribute: record.fact.attribute,
            factId,
          });
          generatedResourceIds.push(factId);
        }
      } else if (command.type === "ingest-source-page") {
        const manifestId = resourceId(
          "source-manifest",
          namespace,
          snapshot.head.sequence + 1,
        );
        pending.push({
          kind: "source-manifest",
          payload: asJson({
            manifestId,
            formatVersion: command.commit.formatVersion,
            connectorInstanceId: command.connectorInstanceId,
            candidateCheckpoint: command.commit.candidateCheckpoint,
            changes: command.commit.changes,
          }),
        });
        generatedResourceIds.push(manifestId);
        for (const [index, change] of command.commit.changes.entries()) {
          if (change.type === "quarantined") {
            const auditId = resourceId(
              "audit",
              namespace,
              snapshot.head.sequence + pending.length + 1,
            );
            pending.push({
              kind: "audit",
              payload: asJson({
                auditId,
                action: "quarantine-source",
                connectorInstanceId: command.connectorInstanceId,
                sourceManifestId: manifestId,
                changeIndex: index,
                quarantine: change,
              }),
            });
            generatedResourceIds.push(auditId);
          } else {
            const workId = resourceId(
              "desired-work",
              namespace,
              snapshot.head.sequence + pending.length + 1,
            );
            pending.push({
              kind: "desired-work",
              payload: asJson({
                workId,
                formatVersion: command.commit.formatVersion,
                connectorInstanceId: command.connectorInstanceId,
                sourceManifestId: manifestId,
                changeIndex: index,
                change,
              }),
            });
            generatedResourceIds.push(workId);
          }
        }
      } else {
        const auditId = resourceId(
          "audit",
          namespace,
          snapshot.head.sequence + 1,
        );
        pending.push({
          kind: "audit",
          payload: asJson({
            auditId,
            action: "purge-source",
            connectorInstanceId: command.connectorInstanceId,
            externalId: command.externalId,
            reason: command.reason,
          }),
        });
        generatedResourceIds.push(auditId);
      }

      if (rejection !== null)
        return this.#nonApplied(envelope, envelopeHash, snapshot, rejection);

      const rows = await this.#rows(snapshot.head, pending);
      const last = rows.at(-1);
      if (last === undefined) throw new PortableLedgerExecutionError();
      const nextHead = Object.freeze({
        revision: resourceId("revision", namespace, last.sequence),
        sequence: last.sequence,
        hash: last.chainHash,
      });
      const result = LedgerCommandResultSchema.parse({
        protocolVersion: 1,
        status: "applied",
        commandId: envelope.commandId,
        revision: nextHead.revision,
        chainSequence: nextHead.sequence,
        chainHash: nextHead.hash,
        generatedResourceIds,
      });
      return freezeExecution({
        envelopeHash,
        result,
        mutation: {
          expectedHead: snapshot.head,
          nextHead,
          rows,
          facts,
          currentFacts,
          commandResult: {
            idempotencyKey: envelope.idempotencyKey,
            commandId: envelope.commandId,
            envelopeHash,
            result,
          },
        },
      });
    } catch (error) {
      if (error instanceof PortableLedgerExecutionError) throw error;
      throw new PortableLedgerExecutionError();
    }
  }

  async #nonApplied(
    envelope: LedgerCommandEnvelope,
    envelopeHash: string,
    snapshot: PortableLedgerCommandSnapshot,
    rawResult: LedgerCommandResult,
  ): Promise<PortableLedgerExecution> {
    const result = LedgerCommandResultSchema.parse(rawResult);
    return freezeExecution({
      envelopeHash,
      result,
      mutation: {
        expectedHead: snapshot.head,
        nextHead: snapshot.head,
        rows: [],
        facts: [],
        currentFacts: [],
        commandResult: {
          idempotencyKey: envelope.idempotencyKey,
          commandId: envelope.commandId,
          envelopeHash,
          result,
        },
      },
    });
  }

  async #factRecord(input: {
    readonly space: SpaceContext;
    readonly namespace: string;
    readonly envelope: LedgerCommandEnvelope;
    readonly sequence: number;
    readonly previousChainHash: string | null;
    readonly factId: string;
    readonly entityId: string;
    readonly path: string;
    readonly attribute: string;
    readonly value: JsonValue | null;
    readonly dedupeFingerprint?: string;
    readonly confidence: number;
    readonly validAt?: string;
    readonly provenance: JsonValue;
    readonly replacesFactId?: string;
    readonly tombstone: boolean;
  }): Promise<{ readonly fact: FactRecord }> {
    const valueHash = await this.#digest(input.value);
    const withoutChain = {
      factId: input.factId,
      factUuid: resourceId("fact-uuid", input.namespace, input.sequence),
      entityId: input.entityId,
      path: input.path,
      attribute: input.attribute,
      value: input.value,
      valueHash,
      ...(input.dedupeFingerprint === undefined
        ? {}
        : { dedupeFingerprint: input.dedupeFingerprint }),
      authority: input.space.authority,
      confidence: input.confidence,
      ...(input.validAt === undefined ? {} : { validAt: input.validAt }),
      assertedAt: input.envelope.issuedAt,
      provenance: input.provenance,
      ...(input.replacesFactId === undefined
        ? {}
        : { replacesFactId: input.replacesFactId }),
      tombstone: input.tombstone,
      chainSequence: input.sequence,
    };
    const payloadHash = await this.#digest(
      ledgerPayloadHashMaterial("fact", asJson(withoutChain)),
    );
    const chainHash = await this.#digest(
      ledgerChainHashMaterial({
        previousChainHash: input.previousChainHash,
        sequence: input.sequence,
        kind: "fact",
        payloadHash,
      }),
    );
    return {
      fact: FactRecordSchema.parse({ ...withoutChain, chainHash }),
    };
  }

  async #rows(
    head: PortableLedgerChainHead,
    pending: readonly PendingRow[],
  ): Promise<LedgerRow[]> {
    let sequence = head.sequence;
    let previousChainHash = head.hash;
    const rows: LedgerRow[] = [];
    for (const item of pending) {
      sequence += 1;
      const payloadHash = await this.#digest(
        ledgerPayloadHashMaterial(item.kind, item.payload),
      );
      const chainHash = await this.#digest(
        ledgerChainHashMaterial({
          previousChainHash,
          sequence,
          kind: item.kind,
          payloadHash,
        }),
      );
      rows.push(
        LedgerRowSchema.parse({
          sequence,
          kind: item.kind,
          payload: item.payload,
          previousChainHash,
          payloadHash,
          chainHash,
        }),
      );
      previousChainHash = chainHash;
    }
    return rows;
  }

  async #digest(value: JsonValue): Promise<string> {
    return HashSchema.parse(await this.hasher.digestJson(value, "sha-256"));
  }

  async #spaceNamespace(space: SpaceContext): Promise<string> {
    const digest = await this.#digest(
      asJson({
        domain: SPACE_RESOURCE_NAMESPACE_DOMAIN,
        spaceId: space.spaceId,
      }),
    );
    const namespace = SHA256_PATTERN.exec(digest)?.[1];
    if (namespace === undefined) throw new PortableLedgerExecutionError();
    return namespace.toLowerCase();
  }
}

function parseSnapshot(
  snapshot: PortableLedgerCommandSnapshot,
  namespace: string,
): PortableLedgerCommandSnapshot {
  const { head } = snapshot;
  if (
    !Number.isSafeInteger(head.sequence) ||
    head.sequence < 0 ||
    (head.sequence === 0 && (head.revision !== null || head.hash !== null)) ||
    (head.sequence > 0 &&
      (revisionSequence(head.revision, namespace) !== head.sequence ||
        !HashSchema.safeParse(head.hash).success))
  ) {
    throw new PortableLedgerExecutionError();
  }
  const previousCommand =
    snapshot.previousCommand === null
      ? null
      : {
          envelopeHash: HashSchema.parse(snapshot.previousCommand.envelopeHash),
          result: LedgerCommandResultSchema.parse(
            snapshot.previousCommand.result,
          ),
        };
  const logicalCurrentFact =
    snapshot.logicalCurrentFact === null
      ? null
      : FactRecordSchema.parse(snapshot.logicalCurrentFact);
  const selectedFact =
    snapshot.selectedFact === null
      ? null
      : FactRecordSchema.parse(snapshot.selectedFact);
  if (
    snapshot.duplicateResourceId !== null &&
    (typeof snapshot.duplicateResourceId !== "string" ||
      snapshot.duplicateResourceId.length === 0)
  ) {
    throw new PortableLedgerExecutionError();
  }
  if (typeof snapshot.selectedFactIsCurrent !== "boolean")
    throw new PortableLedgerExecutionError();
  return Object.freeze({
    head: Object.freeze({ ...head }),
    previousCommand,
    duplicateResourceId: snapshot.duplicateResourceId,
    logicalCurrentFact,
    selectedFact,
    selectedFactIsCurrent: snapshot.selectedFactIsCurrent === true,
  });
}

function resourceId(
  kind: PortableLedgerResourceKind,
  namespace: string,
  sequence: number,
): string {
  if (
    !/^[0-9a-f]{64}$/u.test(namespace) ||
    !Number.isSafeInteger(sequence) ||
    sequence < 0
  ) {
    throw new PortableLedgerExecutionError();
  }
  return `${kind}:${namespace}:${sequence}`;
}

function currentRevision(
  head: PortableLedgerChainHead,
  namespace: string,
): string {
  return resourceId("revision", namespace, head.sequence);
}

function normalizeResultRevisions(
  result: LedgerCommandResult,
  namespace: string,
): LedgerCommandResult {
  if (result.status === "rejected") return result;
  const encodedRevision =
    result.status === "stale-precondition"
      ? result.currentRevision
      : result.revision;
  const sequence = revisionSequence(encodedRevision, namespace);
  if (
    sequence === null ||
    ((result.status === "applied" || result.status === "idempotent-replay") &&
      sequence === 0) ||
    (result.status === "applied" && sequence !== result.chainSequence)
  ) {
    throw new PortableLedgerExecutionError();
  }
  const revision = resourceId("revision", namespace, sequence);
  return LedgerCommandResultSchema.parse(
    result.status === "stale-precondition"
      ? { ...result, currentRevision: revision }
      : { ...result, revision },
  );
}

function revisionMatches(
  expected: string,
  current: string | null,
  namespace: string,
): boolean {
  if (expected === current) return true;
  if (current === null) return false;
  const expectedSequence = revisionSequence(expected, namespace);
  return (
    expectedSequence !== null &&
    expectedSequence === revisionSequence(current, namespace)
  );
}

/** Accept legacy revision:<sequence> only as transition input. */
function revisionSequence(
  revision: string | null,
  namespace: string,
): number | null {
  if (revision === null) return null;
  const legacyPrefix = "revision:";
  const namespacedPrefix = `${legacyPrefix}${namespace}:`;
  const encodedSequence = revision.startsWith(namespacedPrefix)
    ? revision.slice(namespacedPrefix.length)
    : revision.startsWith(legacyPrefix) &&
        revision.indexOf(":", legacyPrefix.length) === -1
      ? revision.slice(legacyPrefix.length)
      : null;
  if (
    encodedSequence === null ||
    !DECIMAL_SEQUENCE_PATTERN.test(encodedSequence)
  ) {
    return null;
  }
  const sequence = Number(encodedSequence);
  return Number.isSafeInteger(sequence) ? sequence : null;
}

function priorOutcome(
  envelope: LedgerCommandEnvelope,
  envelopeHash: string,
  snapshot: PortableLedgerCommandSnapshot,
  namespace: string,
): PortableLedgerExecution | null {
  const previous = snapshot.previousCommand;
  if (previous === null) return null;
  if (previous.envelopeHash !== envelopeHash) {
    return freezeExecution({
      envelopeHash,
      result: rejected(
        envelope,
        "conflict",
        "Idempotency key was already used for a different command",
      ),
      mutation: null,
    });
  }
  if (
    previous.result.status !== "applied" &&
    previous.result.status !== "idempotent-replay"
  ) {
    return freezeExecution({
      envelopeHash,
      result: normalizeResultRevisions(previous.result, namespace),
      mutation: null,
    });
  }
  const normalized = normalizeResultRevisions(previous.result, namespace);
  if (
    normalized.status !== "applied" &&
    normalized.status !== "idempotent-replay"
  ) {
    throw new PortableLedgerExecutionError();
  }
  return freezeExecution({
    envelopeHash,
    result: LedgerCommandResultSchema.parse({
      protocolVersion: 1,
      status: "idempotent-replay",
      commandId: envelope.commandId,
      revision: normalized.revision,
    }),
    mutation: null,
  });
}

function rejected(
  envelope: LedgerCommandEnvelope,
  code: "conflict" | "not_found" | "invalid_request",
  message: string,
): LedgerCommandResult {
  return LedgerCommandResultSchema.parse({
    protocolVersion: 1,
    status: "rejected",
    commandId: envelope.commandId,
    error: {
      protocolVersion: 1,
      code,
      message,
      retryable: false,
    },
  });
}

function invalidEnvelopeResult(): LedgerCommandResult {
  return LedgerCommandResultSchema.parse({
    protocolVersion: 1,
    status: "rejected",
    commandId: "invalid-command",
    error: {
      protocolVersion: 1,
      code: "invalid_request",
      message: "Ledger command envelope is invalid",
      retryable: false,
    },
  });
}

function asJson(value: unknown): JsonValue {
  return JsonValueSchema.parse(JSON.parse(JSON.stringify(value)) as unknown);
}

function freezeExecution(
  input: PortableLedgerExecution,
): PortableLedgerExecution {
  return deepFreeze(input);
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value))
    return value;
  for (const nested of Object.values(value)) deepFreeze(nested);
  return Object.freeze(value);
}
