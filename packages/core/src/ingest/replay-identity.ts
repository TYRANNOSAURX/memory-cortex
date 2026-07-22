import type {
  JsonValue,
  LedgerCommandEnvelope,
  SanitizedSourcePageCommit,
} from "@memory-cortex/contracts";

const REPLAY_TIME_SENTINEL = "1970-01-01T00:00:00.000Z";

/**
 * Removes host-owned acceptance time from replay identity while retaining all
 * provider data and sanitized content. The first accepted command still stores
 * and hash-chains its real trusted timestamp.
 */
export function ingestReplayCommitHashMaterial(
  commit: SanitizedSourcePageCommit,
): JsonValue {
  return {
    formatVersion: commit.formatVersion,
    changes: commit.changes.map((change) =>
      change.type === "upsert"
        ? {
            ...change,
            manifest: {
              ...change.manifest,
              observedAt: REPLAY_TIME_SENTINEL,
            },
          }
        : { ...change, observedAt: REPLAY_TIME_SENTINEL },
    ) as unknown as JsonValue,
    candidateCheckpoint: {
      ...commit.candidateCheckpoint,
      observedAt: REPLAY_TIME_SENTINEL,
    } as unknown as JsonValue,
  };
}

export function ledgerEnvelopeHashMaterial(
  envelope: LedgerCommandEnvelope,
): JsonValue {
  if (envelope.command.type !== "ingest-source-page") {
    return envelope as unknown as JsonValue;
  }
  return {
    ...envelope,
    issuedAt: REPLAY_TIME_SENTINEL,
    command: {
      ...envelope.command,
      commit: ingestReplayCommitHashMaterial(envelope.command.commit),
    },
  } as JsonValue;
}
