import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  buildLegacyV4CanonicalDeltaQuery,
  LegacyV4CanonicalDeltaError,
  verifyLegacyV4CanonicalDelta,
  type LegacyV4CanonicalFact,
  type LegacyV4ChainAnchor,
} from "../src/legacy-v4-canonical-delta.js";

const EVIDENCE = "e".repeat(64);
const BASE_HEAD = "a".repeat(64);
const SOURCE_A = sha256("source-a");
const SOURCE_B = sha256("source-b");
const PRIVATE_VALUE = "private-source-memory-fixture";

describe("legacy v4 canonical D1 delta capture", () => {
  it("builds one bounded read-only statement covering every canonical fact column", () => {
    const query = buildLegacyV4CanonicalDeltaQuery({
      baselineMaxFactId: 1035,
      checkpointMaxFactId: 1048,
      maxDeltaFacts: 100,
    });

    expect(query.sql).toContain("SELECT id, fact_uuid, entity_id, entity_type");
    expect(query.sql).toContain("WHERE id > CAST(? AS INTEGER)");
    expect(query.sql).toContain("LEFT JOIN delta ON 1 = 1");
    expect(query.sql).not.toMatch(
      /\b(?:INSERT|UPDATE|DELETE|REPLACE|DROP)\b/iu,
    );
    expect(query.params).toEqual([
      "1048",
      "1035",
      "1048",
      "1035",
      "1048",
      "101",
    ]);
  });

  it("verifies a canonical chain extension and keeps values out of the receipt", () => {
    const fact = fixtureFact(1036, PRIVATE_VALUE);
    const checkpoint = anchor({
      rows: 1036,
      maxFactId: 1036,
      chainHead: chainStep(BASE_HEAD, fact),
    });
    const capture = verifyLegacyV4CanonicalDelta({
      baseline: anchor({ rows: 1035, maxFactId: 1035, chainHead: BASE_HEAD }),
      checkpoint,
      maxDeltaFacts: 10,
      rows: [snapshotRow(fact, checkpoint)],
    });

    expect(capture.facts).toEqual([fact]);
    expect(capture.receipt.delta).toMatchObject({
      facts: 1,
      firstFactId: 1036,
      lastFactId: 1036,
      chainExtensionVerified: true,
    });
    expect(capture.receipt.baseline.sourceBindingSha256).toBe(SOURCE_A);
    expect(capture.receipt.checkpoint.sourceBindingSha256).toBe(SOURCE_A);
    expect(JSON.stringify(capture.receipt)).not.toContain(PRIVATE_VALUE);
    expect(JSON.stringify(capture.receipt)).not.toContain(fact.entity_id);
  });

  it("accepts a checkpoint behind a newer live database without trusting the live head", () => {
    const fact = fixtureFact(1036, PRIVATE_VALUE);
    const checkpoint = anchor({
      rows: 1036,
      maxFactId: 1036,
      chainHead: chainStep(BASE_HEAD, fact),
    });
    const row = {
      ...snapshotRow(fact, checkpoint),
      __mc_database_rows: 1040,
      __mc_database_max_fact_id: 1040,
      __mc_database_chain_head: "f".repeat(64),
    };
    const capture = verifyLegacyV4CanonicalDelta({
      baseline: anchor({ rows: 1035, maxFactId: 1035, chainHead: BASE_HEAD }),
      checkpoint,
      maxDeltaFacts: 10,
      rows: [row],
    });

    expect(capture.receipt.sourceSnapshot.databaseHeadMatchedCheckpoint).toBe(
      false,
    );
    expect(capture.receipt.delta.chainExtensionVerified).toBe(true);
  });

  it("handles an empty extension through the query's null sentinel row", () => {
    const baseline = anchor({
      rows: 1035,
      maxFactId: 1035,
      chainHead: BASE_HEAD,
    });
    const sentinel = {
      ...snapshotHeader(baseline),
      id: null,
    };
    const capture = verifyLegacyV4CanonicalDelta({
      baseline,
      checkpoint: baseline,
      maxDeltaFacts: 10,
      rows: [sentinel],
    });

    expect(capture.facts).toEqual([]);
    expect(capture.receipt.delta).toMatchObject({
      facts: 0,
      firstFactId: null,
      lastFactId: null,
      chainExtensionVerified: true,
    });
  });

  it("rejects crossed source anchors and binds the source into the capture digest", () => {
    const sourceAFact = fixtureFact(1036, PRIVATE_VALUE);
    const sourceACheckpoint = anchor({
      rows: 1036,
      maxFactId: 1036,
      chainHead: chainStep(BASE_HEAD, sourceAFact),
    });
    const sourceABaseline = anchor({
      rows: 1035,
      maxFactId: 1035,
      chainHead: BASE_HEAD,
    });
    const sourceBCheckpoint = anchor({
      rows: 1036,
      maxFactId: 1036,
      chainHead: sourceACheckpoint.chainHead,
      sourceBindingSha256: SOURCE_B,
    });

    expectCode(
      () =>
        verifyLegacyV4CanonicalDelta({
          baseline: sourceABaseline,
          checkpoint: sourceBCheckpoint,
          maxDeltaFacts: 10,
          rows: [snapshotRow(sourceAFact, sourceBCheckpoint)],
        }),
      "anchor-invalid",
    );

    const sourceACapture = verifyLegacyV4CanonicalDelta({
      baseline: sourceABaseline,
      checkpoint: sourceACheckpoint,
      maxDeltaFacts: 10,
      rows: [snapshotRow(sourceAFact, sourceACheckpoint)],
    });
    const sourceBBaseline = anchor({
      rows: 1035,
      maxFactId: 1035,
      chainHead: BASE_HEAD,
      sourceBindingSha256: SOURCE_B,
    });
    const sourceBCapture = verifyLegacyV4CanonicalDelta({
      baseline: sourceBBaseline,
      checkpoint: sourceBCheckpoint,
      maxDeltaFacts: 10,
      rows: [snapshotRow(sourceAFact, sourceBCheckpoint)],
    });
    expect(sourceBCapture.receipt.baseline.sourceBindingSha256).toBe(SOURCE_B);
    expect(sourceBCapture.receipt.captureSha256).not.toBe(
      sourceACapture.receipt.captureSha256,
    );
  });

  it("fails closed on overflow, mutation, and incomplete checkpoint snapshots", () => {
    const fact = fixtureFact(1036, PRIVATE_VALUE);
    const checkpoint = anchor({
      rows: 1036,
      maxFactId: 1036,
      chainHead: chainStep(BASE_HEAD, fact),
    });
    const baseline = anchor({
      rows: 1035,
      maxFactId: 1035,
      chainHead: BASE_HEAD,
    });

    expectCode(
      () =>
        verifyLegacyV4CanonicalDelta({
          baseline,
          checkpoint,
          maxDeltaFacts: 1,
          rows: [{ ...snapshotRow(fact, checkpoint), __mc_delta_rows: 2 }],
        }),
      "capture-response-invalid",
    );
    expectCode(
      () =>
        verifyLegacyV4CanonicalDelta({
          baseline,
          checkpoint,
          maxDeltaFacts: 10,
          rows: [
            {
              ...snapshotRow(fact, checkpoint),
              value: `${PRIVATE_VALUE}-tampered`,
            },
          ],
        }),
      "fact-chain-invalid",
    );
    expectCode(
      () =>
        verifyLegacyV4CanonicalDelta({
          baseline,
          checkpoint,
          maxDeltaFacts: 10,
          rows: [
            {
              ...snapshotRow(fact, checkpoint),
              __mc_bounded_rows: 1035,
            },
          ],
        }),
      "checkpoint-not-present",
    );
  });
});

function fixtureFact(id: number, value: string): LegacyV4CanonicalFact {
  return Object.freeze({
    id,
    fact_uuid: `00000000-0000-7000-8000-${String(id).padStart(12, "0")}`,
    entity_id: "private-entity-id",
    entity_type: "project",
    path: "/private/path/",
    attribute: "content",
    value,
    value_type: "text",
    value_hash: sha256(value),
    kind: "semantic",
    confidence: 0.9,
    valid_from: "2026-07-19T00:00:00.000Z",
    valid_until: null,
    asserted_at: "2026-07-19T00:00:00.000Z",
    replaces: 1000,
    is_tombstone: 0,
    source_type: "interactive",
    source_ref: null,
    asserted_by: "fixture-principal",
    authority_class: "interactive",
    schema_version: 2,
    archived: 0,
    archived_at: null,
  });
}

function anchor(fields: {
  rows: number;
  maxFactId: number;
  chainHead: string;
  sourceBindingSha256?: string;
}): LegacyV4ChainAnchor {
  return {
    chainVersion: 1,
    sourceBindingSha256: fields.sourceBindingSha256 ?? SOURCE_A,
    evidenceSha256: EVIDENCE,
    authentication: "off-account-continuity-only",
    rows: fields.rows,
    maxFactId: fields.maxFactId,
    chainHead: fields.chainHead,
  };
}

function snapshotHeader(checkpoint: LegacyV4ChainAnchor) {
  return {
    __mc_database_rows: checkpoint.rows,
    __mc_database_max_fact_id: checkpoint.maxFactId,
    __mc_bounded_rows: checkpoint.rows,
    __mc_delta_rows: 0,
    __mc_database_chain_head: checkpoint.chainHead,
    __mc_database_chain_version: "1",
  };
}

function snapshotRow(
  fact: LegacyV4CanonicalFact,
  checkpoint: LegacyV4ChainAnchor,
) {
  return {
    ...snapshotHeader(checkpoint),
    __mc_delta_rows: 1,
    ...fact,
  };
}

function chainStep(head: string, fact: LegacyV4CanonicalFact): string {
  return sha256(`v1|${head}|${JSON.stringify(canonicalFact(fact))}`);
}

function canonicalFact(fact: LegacyV4CanonicalFact): readonly unknown[] {
  return [
    fact.id,
    fact.fact_uuid,
    fact.entity_id,
    fact.entity_type,
    fact.path,
    fact.attribute,
    fact.value,
    fact.value_type,
    fact.value_hash,
    fact.kind,
    fact.confidence,
    fact.valid_from,
    fact.valid_until,
    fact.asserted_at,
    fact.replaces,
    fact.is_tombstone,
    fact.source_type,
    fact.source_ref,
    fact.asserted_by,
    fact.authority_class,
    fact.schema_version,
    fact.archived,
    fact.archived_at,
  ];
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function expectCode(action: () => unknown, code: string): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(LegacyV4CanonicalDeltaError);
    expect(error).toMatchObject({ code });
    expect(String(error)).not.toContain(PRIVATE_VALUE);
    return;
  }
  throw new Error("expected verifier to fail");
}
