import type {
  AssertFactRequest,
  Authority,
  FactRecord,
  Hasher,
  JsonValue,
  Provenance,
} from "@memory-cortex/contracts";

interface CandidateFact {
  readonly fact: AssertFactRequest;
  readonly provenance: Provenance;
  readonly authority: Authority;
}

/**
 * Fingerprints one observation, not merely its normalized value. Source
 * revision (or observation time when no revision exists), validity, confidence,
 * and provenance keep equal values from distinct observations legitimate.
 */
export async function fingerprintCandidateFact(
  hasher: Hasher,
  candidate: CandidateFact,
): Promise<string> {
  return hasher.digestJson(
    descriptor(
      candidate.fact,
      candidate.provenance,
      candidate.authority,
      candidate.fact.confidence ?? 1,
    ),
    "sha-256",
  );
}

export async function fingerprintStoredFact(
  hasher: Hasher,
  fact: FactRecord,
): Promise<string> {
  if (fact.value === null) {
    return hasher.digestJson(
      {
        tombstone: true,
        factId: fact.factId,
      },
      "sha-256",
    );
  }
  return hasher.digestJson(
    descriptor(
      {
        entityId: fact.entityId,
        path: fact.path,
        attribute: fact.attribute,
        value: fact.value,
        confidence: fact.confidence,
        ...(fact.validAt === undefined ? {} : { validAt: fact.validAt }),
      },
      fact.provenance,
      fact.authority,
      fact.confidence,
    ),
    "sha-256",
  );
}

function descriptor(
  fact: AssertFactRequest,
  provenance: Provenance,
  authority: Authority,
  confidence: number,
): JsonValue {
  const observationIdentity =
    provenance.sourceRevision === undefined
      ? { observedAt: provenance.observedAt }
      : { sourceRevision: provenance.sourceRevision };
  return {
    fingerprintVersion: 1,
    entityId: fact.entityId,
    path: fact.path,
    attribute: fact.attribute,
    value: fact.value,
    confidence,
    validAt: fact.validAt ?? null,
    authority,
    provenance: {
      kind: provenance.kind,
      sourceId: provenance.sourceId,
      ...observationIdentity,
      connectorId: provenance.connectorId ?? null,
      externalId: provenance.externalId ?? null,
      parentFactId: provenance.parentFactId ?? null,
    },
  };
}
