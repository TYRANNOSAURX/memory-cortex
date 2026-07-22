import { createHash } from "node:crypto";

import type {
  LocalConnectorProjectionWorkStatus,
  LocalRuntimeQueryProvider,
} from "@memory-cortex/adapters-local";
import {
  TimestampSchema,
  type LedgerCommandEnvelope,
  type SingleWriter,
  type SpaceContext,
} from "@memory-cortex/contracts";
import type { ProjectionRunner } from "@memory-cortex/runtime-common";

const MAX_RETIREMENT_BATCHES = 100_000;
const MAX_CONVERGENCE_PASSES = 10_000;
const PROJECTION_SEED_LIMIT = 1_000;
const PROJECTION_RECONCILE_LIMIT = 100;

export interface LocalConnectorRetirementRuntime {
  readonly space: SpaceContext;
  readonly writer: SingleWriter;
  readonly projections: LocalRuntimeQueryProvider;
  readonly projectionReconciler: ProjectionRunner;
  readonly projectionGeneration: number;
}

export interface RetireLocalConnectorSourcesOptions {
  readonly connectorId: string;
  /** Stable operator-generated identity reused across every retry. */
  readonly retirementId: string;
  readonly observedAt: string;
  readonly batchSize?: number;
}

export interface LocalConnectorRetirementResult {
  readonly connectorId: string;
  readonly retirementId: string;
  readonly sourcesRetired: number;
  readonly batchesCommitted: number;
  readonly currentDocuments: 0;
  readonly projectionWork: LocalConnectorProjectionWorkStatus;
  /** Sanitized canonical ledger rows are append-only and intentionally kept. */
  readonly immutableLedgerHistoryRetained: true;
}

/**
 * Remove every current source owned by a connector from active search.
 *
 * Each bounded page is an ordinary sanitized ingest-source-page delete with a
 * generation above the canonical source head. Stable, content-derived command
 * identities make a process crash safe to retry. The immutable sanitized
 * ledger history remains available for audit, backup, and deterministic
 * restore; only exact/vector search projections are retired.
 */
export async function retireLocalConnectorSources(
  runtime: LocalConnectorRetirementRuntime,
  options: RetireLocalConnectorSourcesOptions,
): Promise<LocalConnectorRetirementResult> {
  const connectorId = validIdentifier(options.connectorId, "connectorId");
  const retirementId = validIdentifier(options.retirementId, "retirementId");
  const observedAt = TimestampSchema.parse(options.observedAt);
  const batchSize = boundedBatchSize(options.batchSize ?? 100);
  if (
    !Number.isSafeInteger(runtime.projectionGeneration) ||
    runtime.projectionGeneration < 0
  ) {
    throw new TypeError("Local projection generation is invalid");
  }

  let sourcesRetired = 0;
  let batchesCommitted = 0;
  while (batchesCommitted < MAX_RETIREMENT_BATCHES) {
    const page = await runtime.projections.listConnectorSourceHeads(
      runtime.space,
      connectorId,
      { limit: batchSize, presentOnly: true },
    );
    if (page.sources.length === 0) break;
    const envelope = retirementEnvelope(
      connectorId,
      retirementId,
      observedAt,
      page.sources.map(({ externalId, generation }) => {
        if (generation >= Number.MAX_SAFE_INTEGER) {
          throw new RangeError("Connector source generation is exhausted");
        }
        return {
          type: "delete" as const,
          externalId,
          revision: retirementRevision(connectorId, retirementId, externalId),
          observedAt,
          generation: generation + 1,
        };
      }),
    );
    const result = await runtime.writer.submit(runtime.space, envelope);
    if (result.status !== "applied" && result.status !== "idempotent-replay") {
      throw new Error(`Connector retirement ledger write ${result.status}`);
    }
    sourcesRetired += page.sources.length;
    batchesCommitted += 1;
  }
  if (batchesCommitted === MAX_RETIREMENT_BATCHES) {
    throw new Error("Connector retirement batch limit exceeded");
  }

  const projectionWork = await convergeConnectorProjections(
    runtime,
    connectorId,
  );
  const remaining = await runtime.projections.countCurrentConnectorDocuments(
    runtime.space,
    connectorId,
  );
  if (remaining !== 0) {
    throw new Error("Connector retirement left current search documents");
  }
  const present = await runtime.projections.listConnectorSourceHeads(
    runtime.space,
    connectorId,
    { limit: 1, presentOnly: true },
  );
  if (present.sources.length !== 0) {
    throw new Error(
      "Connector retirement did not reach a canonical fixed point",
    );
  }
  return Object.freeze({
    connectorId,
    retirementId,
    sourcesRetired,
    batchesCommitted,
    currentDocuments: 0 as const,
    projectionWork,
    immutableLedgerHistoryRetained: true as const,
  });
}

async function convergeConnectorProjections(
  runtime: LocalConnectorRetirementRuntime,
  connectorId: string,
): Promise<LocalConnectorProjectionWorkStatus> {
  for (let pass = 0; pass < MAX_CONVERGENCE_PASSES; pass += 1) {
    let status = await runtime.projections.connectorCurrentProjectionWorkStatus(
      runtime.space,
      connectorId,
    );
    if (status.dead > 0) {
      throw new Error("Connector retirement projection work is dead");
    }
    if (status.missing > 0) {
      const seeded = await runtime.projections.seedMissingProjections(
        runtime.projectionGeneration,
        Date.now(),
        PROJECTION_SEED_LIMIT,
      );
      if (seeded === 0) {
        throw new Error("Connector retirement projection work is missing");
      }
      continue;
    }
    if (status.failed > 0) {
      // A later invocation can resume once the durable retry deadline is due.
      throw new Error("Connector retirement projection work requires retry");
    }
    if (status.pending > 0 || status.projecting > 0) {
      const completed = await runtime.projectionReconciler.reconcileSpace(
        PROJECTION_RECONCILE_LIMIT,
      );
      status = await runtime.projections.connectorCurrentProjectionWorkStatus(
        runtime.space,
        connectorId,
      );
      if (completed === 0 && (status.pending > 0 || status.projecting > 0)) {
        throw new Error("Connector retirement projection work is not due");
      }
      continue;
    }
    if (status.ready !== status.total) {
      throw new Error("Connector retirement projection state is invalid");
    }
    return status;
  }
  throw new Error("Connector retirement projection convergence limit exceeded");
}

function retirementEnvelope(
  connectorId: string,
  retirementId: string,
  observedAt: string,
  changes: readonly {
    readonly type: "delete";
    readonly externalId: string;
    readonly revision: string;
    readonly observedAt: string;
    readonly generation: number;
  }[],
): LedgerCommandEnvelope {
  if (changes.length === 0) {
    throw new TypeError("Connector retirement page is empty");
  }
  const digest = sha256(
    JSON.stringify({ connectorId, retirementId, observedAt, changes }),
  );
  const checkpointSequence = Number.parseInt(digest.slice(0, 12), 16);
  return Object.freeze({
    protocolVersion: 1 as const,
    commandId: `local-connector-retirement-command:${digest}`,
    idempotencyKey: `local-connector-retirement:${digest}`,
    issuedAt: observedAt,
    command: {
      type: "ingest-source-page" as const,
      connectorInstanceId: connectorId,
      commit: {
        formatVersion: 1 as const,
        changes: [...changes],
        candidateCheckpoint: {
          connectorId,
          cursor: {
            connectorId,
            position: {
              kind: "local-connector-retirement",
              retirementDigest: sha256(retirementId),
              batchDigest: digest,
            },
            sequence: checkpointSequence,
          },
          pageId: `local-connector-retirement-page:${digest}`,
          eventCount: changes.length,
          observedAt,
        },
      },
    },
  });
}

function retirementRevision(
  connectorId: string,
  retirementId: string,
  externalId: string,
): string {
  return `local-connector-retirement:${sha256(
    JSON.stringify([connectorId, retirementId, externalId]),
  )}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function validIdentifier(value: string, field: string): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 512 ||
    value !== value.trim()
  ) {
    throw new TypeError(`Connector retirement ${field} is invalid`);
  }
  return value;
}

function boundedBatchSize(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new TypeError("Connector retirement batch size is invalid");
  }
  return value;
}
