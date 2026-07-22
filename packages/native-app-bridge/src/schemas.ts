import {
  FactValueSchema,
  HashSchema,
  HealthComponentSchema,
  HealthReportSchema,
  JsonValueSchema,
  SearchIndexStatusSchema,
  type JsonValue,
} from "@memory-cortex/contracts";
import { z } from "zod";

import {
  NATIVE_APP_PROTOCOL_NAME,
  NATIVE_APP_PROTOCOL_VERSION,
  type NativeAppEvent,
  type NativeAppMethod,
  type NativeAppResponse,
} from "./protocol.js";
import {
  NATIVE_APP_MAX_FACT_VALUE_BYTES,
  NATIVE_APP_MAX_HEALTH_COMPONENTS,
  NATIVE_APP_MAX_TIMESTAMP_CODE_UNITS,
  encodedJsonBytes,
  isBoundedNativeJson,
  isProtocolSafeNumber,
} from "./wire-bounds.js";

const MAX_FRAME_BYTES = 1_048_576;
const id = z.string().trim().min(1).max(512);
const requestId = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/u);
const token = z.string().regex(/^[A-Za-z0-9_-]{32,256}$/u);
const timestamp = z
  .string()
  .max(NATIVE_APP_MAX_TIMESTAMP_CODE_UNITS)
  .datetime({ offset: true })
  .refine(hasNativeTimestampShape, {
    message: "Timestamp is outside the native RFC 3339 profile",
  })
  .refine(hasValidTimestampOffset, {
    message: "Timestamp offset is outside the RFC 3339 range",
  })
  .refine(hasAtMostNineFractionalDigits, {
    message: "Timestamp fractional precision exceeds nine digits",
  });
const nullableRevision = id.nullable();
const safeInteger = z
  .number()
  .int()
  .min(Number.MIN_SAFE_INTEGER)
  .max(Number.MAX_SAFE_INTEGER);
const safePositiveInteger = safeInteger.positive();
const safeNonnegativeInteger = safeInteger.nonnegative();
const safeFiniteNumber = z
  .number()
  .finite()
  .refine(isProtocolSafeNumber, "Number is not protocol-safe");
const authority = z.enum([
  "admin",
  "connector",
  "interactive",
  "session-miner",
]);
const provenanceKind = z.enum([
  "connector",
  "interactive",
  "promotion",
  "session",
]);
const factStatus = z.enum(["current", "retracted", "superseded"]);
const valueType = z.enum(["boolean", "json", "number", "string"]);
const factValue = z
  .unknown()
  .superRefine((value, context) => {
    if (!isBoundedNativeJson(value)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Fact value exceeds the native JSON structural budget",
      });
    }
    if (encodedJsonBytes(value) > NATIVE_APP_MAX_FACT_VALUE_BYTES) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Fact value exceeds the native app mutation bound",
      });
    }
  })
  .pipe(FactValueSchema);

const nativeHealthReport = HealthReportSchema.extend({
  components: z
    .array(HealthComponentSchema)
    .max(NATIVE_APP_MAX_HEALTH_COMPONENTS),
}).strict();

export const NativeAppWireFactSummarySchema = z
  .object({
    factId: id,
    entityId: id,
    path: z.string().min(1).max(512),
    attribute: z.string().min(1).max(512),
    valueType: valueType.nullable(),
    valueHash: HashSchema,
    valuePreview: z.string().max(512),
    valuePreviewTruncated: z.boolean(),
    authority,
    confidence: z.number().min(0).max(1),
    validAt: timestamp.nullable(),
    assertedAt: timestamp,
    provenanceKind,
    status: factStatus,
    revision: safePositiveInteger,
  })
  .strict();

export const NativeAppWireFactDetailSchema =
  NativeAppWireFactSummarySchema.extend({
    value: factValue.nullable(),
    valueTruncated: z.boolean(),
  }).strict();

const provenanceSummary = z
  .object({
    factId: id,
    kind: provenanceKind,
    sourceLabel: z.string().min(1).max(64),
    observedAt: timestamp,
    parentFactId: id.nullable(),
    hasExternalReference: z.boolean(),
  })
  .strict();

const searchProvenance = z
  .object({
    kind: provenanceKind,
    observedAt: timestamp,
    parentFactId: id.nullable(),
  })
  .strict();

const searchItem = z
  .object({
    documentId: id,
    entityId: id.nullable(),
    title: z.string().max(512).nullable(),
    excerpt: z.string().max(512),
    excerptTruncated: z.boolean(),
    sourceKind: z.string().min(1).max(128),
    provenance: z.array(searchProvenance).max(8),
    provenancePartial: z.boolean(),
    matchKinds: z
      .array(z.enum(["exact", "semantic"]))
      .min(1)
      .max(2),
    exactRank: safePositiveInteger.nullable(),
    lexicalScore: safeFiniteNumber.nullable(),
    semanticRank: safePositiveInteger.nullable(),
    semanticSimilarity: z.number().min(-1).max(1).nullable(),
  })
  .strict();

export const NativeAppMutationResultSchema = z
  .object({
    operation: z.enum(["correct", "promote", "retract"]),
    status: z.enum(["applied", "duplicate", "idempotent-replay"]),
    previousFactId: id,
    currentFactId: id.nullable(),
    headRevision: id,
    chainSequence: safePositiveInteger.nullable(),
  })
  .strict();

const mutationResult = (operation: "correct" | "promote" | "retract") =>
  NativeAppMutationResultSchema.extend({
    operation: z.literal(operation),
  }).strict();

const hygieneFactBinding = z
  .object({
    factId: id,
    revision: safePositiveInteger,
    valueHash: HashSchema,
  })
  .strict();

const duplicateProof = z
  .object({
    retained: hygieneFactBinding,
    retracted: hygieneFactBinding,
  })
  .strict()
  .superRefine(({ retained, retracted }, context) => {
    if (retained.factId === retracted.factId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Duplicate proof facts must be distinct",
      });
    }
    if (retained.valueHash !== retracted.valueHash) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Duplicate proof hashes must match",
      });
    }
  });

const proposalObject = z
  .object({
    proposalId: id,
    action: z.enum(["correct", "merge", "retract"]),
    createdAt: timestamp,
    baseRevision: nullableRevision,
    affectedFactIds: z.array(id).min(1).max(2),
    commitSupported: z.boolean(),
    commitBlockCode: z
      .literal("merge-requires-atomic-ledger-command")
      .optional(),
    duplicateProof: duplicateProof.optional(),
  })
  .strict();

const proposal = proposalObject.superRefine(validateProposalBinding);

function validateProposalBinding(
  value: z.infer<typeof proposalObject>,
  context: z.RefinementCtx,
): void {
  if (value.duplicateProof === undefined) return;
  if (
    value.action !== "retract" ||
    value.affectedFactIds.length !== 2 ||
    value.affectedFactIds[0] !== value.duplicateProof.retracted.factId ||
    value.affectedFactIds[1] !== value.duplicateProof.retained.factId ||
    !value.commitSupported
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Duplicate retraction proposal binding is invalid",
    });
  }
}

const summaryFacets = z
  .object({
    scope: z.literal("page"),
    authorities: z
      .object({
        admin: safeNonnegativeInteger,
        connector: safeNonnegativeInteger,
        interactive: safeNonnegativeInteger,
        "session-miner": safeNonnegativeInteger,
      })
      .strict(),
    provenanceKinds: z
      .object({
        connector: safeNonnegativeInteger,
        interactive: safeNonnegativeInteger,
        promotion: safeNonnegativeInteger,
        session: safeNonnegativeInteger,
      })
      .strict(),
    valueTypes: z
      .object({
        boolean: safeNonnegativeInteger,
        json: safeNonnegativeInteger,
        none: safeNonnegativeInteger,
        number: safeNonnegativeInteger,
        string: safeNonnegativeInteger,
      })
      .strict(),
    statuses: z
      .object({
        current: safeNonnegativeInteger,
        retracted: safeNonnegativeInteger,
        superseded: safeNonnegativeInteger,
      })
      .strict(),
  })
  .strict();

const resultSchemas: Readonly<Record<NativeAppMethod, z.ZodTypeAny>> = {
  hello: z
    .object({
      protocol: z.literal(NATIVE_APP_PROTOCOL_NAME),
      protocolVersion: z.literal(NATIVE_APP_PROTOCOL_VERSION),
      bridgeVersion: z.string().min(1).max(64),
      profile: id,
      spaces: z
        .array(
          z
            .object({
              spaceHandle: id,
              displayName: z.string().min(1).max(256),
            })
            .strict(),
        )
        .min(1)
        .max(16),
      capabilities: z.tuple([
        z.literal("spaces.sessions"),
        z.literal("system.summary"),
        z.literal("activity.recent"),
        z.literal("memories.read"),
        z.literal("memories.versioned-write"),
        z.literal("review.pending"),
        z.literal("hygiene.preview"),
        z.literal("hygiene.atomic-single-fact"),
      ]),
      limitations: z.tuple([
        z.literal("live-processing-unavailable"),
        z.literal("atomic-merge-unavailable"),
      ]),
    })
    .strict(),
  "spaces.open": z
    .object({
      spaceSession: token,
      space: z.object({ displayName: z.string().min(1).max(256) }).strict(),
    })
    .strict(),
  "spaces.close": z.object({ closed: z.literal(true) }).strict(),
  "system.summary": z
    .object({
      updatedAt: timestamp,
      space: z.object({ displayName: z.string().min(1).max(256) }).strict(),
      runtime: z
        .object({
          profile: id,
          semantic: z.boolean(),
          reconciliationRequired: z.boolean(),
        })
        .strict(),
      health: nativeHealthReport,
      indexes: SearchIndexStatusSchema,
      ledger: z
        .object({
          head: z
            .object({
              sequence: safeNonnegativeInteger,
              revision: nullableRevision,
              hash: id.nullable(),
            })
            .strict(),
          counts: z
            .object({
              factVersions: safeNonnegativeInteger,
              currentMemories: safeNonnegativeInteger,
              pendingReview: safeNonnegativeInteger,
              retractedMemories: safeNonnegativeInteger,
            })
            .strict(),
          countsPartial: z.boolean(),
        })
        .strict(),
      observation: z
        .object({
          mode: z.literal("recent-ledger-only"),
          liveProcessingAvailable: z.literal(false),
          activeMcpSessions: z.null(),
        })
        .strict(),
    })
    .strict(),
  "activity.recent": z
    .object({
      events: z
        .array(
          z
            .object({
              sequence: safePositiveInteger,
              kind: z.enum([
                "memory.asserted",
                "memory.corrected",
                "memory.promoted",
                "memory.retracted",
              ]),
              factId: id,
              entityId: id,
              path: z.string().min(1).max(512),
              attribute: z.string().min(1).max(512),
              authority,
              occurredAt: timestamp,
            })
            .strict(),
        )
        .max(100),
      windowStartSequence: safeNonnegativeInteger,
      earlierEventsMayExist: z.boolean(),
    })
    .strict(),
  "memory.list": z
    .object({
      memories: z.array(NativeAppWireFactSummarySchema).max(100),
      facets: summaryFacets,
      nextCursor: z.string().min(1).max(128).optional(),
      partial: z.boolean(),
      headRevision: nullableRevision,
    })
    .strict(),
  "memory.search": z
    .object({
      items: z.array(searchItem).max(100),
      partial: z.boolean(),
      warnings: z.array(z.string().max(128)).max(16),
      headRevision: nullableRevision,
    })
    .strict(),
  "memory.detail": z
    .object({
      selectedFactId: id,
      currentFactId: id,
      headRevision: nullableRevision,
      isCurrent: z.boolean(),
      selected: NativeAppWireFactDetailSchema,
      current: NativeAppWireFactDetailSchema,
      history: z.array(NativeAppWireFactSummarySchema).max(256),
      historyComplete: z.boolean(),
      provenance: z.array(provenanceSummary).max(65),
      provenanceComplete: z.boolean(),
    })
    .strict(),
  "review.pending": z
    .object({
      candidates: z.array(NativeAppWireFactSummarySchema).max(100),
      nextCursor: z.string().min(1).max(128).optional(),
      headRevision: nullableRevision,
    })
    .strict(),
  "memory.promote": mutationResult("promote"),
  "memory.correct": mutationResult("correct"),
  "memory.retract": mutationResult("retract"),
  "hygiene.propose": z.union([
    proposal,
    z
      .object({
        scan: z
          .object({
            examined: safeNonnegativeInteger.max(500),
            partial: z.boolean(),
            supportedChecks: z.tuple([z.literal("exact-value-duplicates")]),
            unsupportedChecks: z.tuple([
              z.literal("semantic-duplicates-require-model-policy"),
              z.literal("staleness-requires-domain-retention-policy"),
              z.literal("contradictions-require-domain-schema"),
            ]),
          })
          .strict(),
        proposals: z.array(proposal).max(50),
      })
      .strict(),
  ]),
  "hygiene.preview": proposalObject
    .extend({
      stale: z.boolean(),
      before: z.array(NativeAppWireFactSummarySchema).min(1).max(2),
      after: z.union([
        z
          .object({
            kind: z.literal("correction"),
            valueType,
            valuePreview: z.string().max(512),
            confidence: z.number().min(0).max(1),
            validAt: timestamp.nullable(),
          })
          .strict(),
        z
          .object({
            kind: z.literal("retraction"),
            reason: z.string().min(1).max(512),
          })
          .strict(),
        z
          .object({
            kind: z.literal("merge"),
            atomicLedgerCommandRequired: z.literal(true),
            sourceFactId: id,
            targetFactId: id,
          })
          .strict(),
      ]),
      confirmationToken: token,
    })
    .strict()
    .superRefine(validateProposalBinding),
  "hygiene.commit": z.union([
    mutationResult("correct"),
    mutationResult("retract"),
  ]),
};

const expectedRevision = id;
const paramsSchemas: Readonly<Record<NativeAppMethod, z.ZodTypeAny>> = {
  hello: z.object({ supportedVersions: z.tuple([z.literal(1)]) }).strict(),
  "spaces.open": z.object({ spaceHandle: id }).strict(),
  "spaces.close": z.object({}).strict(),
  "system.summary": z.object({}).strict(),
  "activity.recent": z
    .object({ limit: z.number().int().positive().max(100).optional() })
    .strict(),
  "memory.list": z
    .object({
      cursor: z.string().min(1).max(128).optional(),
      limit: z.number().int().positive().max(100).optional(),
      filters: z
        .object({
          authorities: z.array(authority).min(1).max(4).optional(),
          provenanceKinds: z.array(provenanceKind).min(1).max(4).optional(),
          valueTypes: z.array(valueType).min(1).max(4).optional(),
          entityId: id.optional(),
          pathPrefix: z.string().min(1).max(512).optional(),
          attribute: z.string().min(1).max(512).optional(),
          status: z
            .enum(["all", "current", "retracted", "superseded"])
            .optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  "memory.search": z
    .object({
      query: z.string().trim().min(1).max(512),
      limit: z.number().int().positive().max(100).optional(),
      filters: z
        .object({
          entityIds: z.array(id).max(100).optional(),
          sourceKinds: z.array(id).max(100).optional(),
          authorities: z.array(authority).max(4).optional(),
          metadata: z.record(JsonValueSchema).optional(),
        })
        .strict()
        .optional(),
      includeProvenance: z.boolean().optional(),
    })
    .strict(),
  "memory.detail": z.object({ factId: id }).strict(),
  "review.pending": z
    .object({
      cursor: z.string().min(1).max(128).optional(),
      limit: z.number().int().positive().max(100).optional(),
    })
    .strict(),
  "memory.promote": z.object({ factId: id, expectedRevision }).strict(),
  "memory.correct": z
    .object({
      factId: id,
      expectedRevision,
      value: factValue,
      confidence: z.number().min(0).max(1).optional(),
      validAt: timestamp.nullable().optional(),
    })
    .strict(),
  "memory.retract": z
    .object({
      factId: id,
      expectedRevision,
      reason: z.string().trim().min(1).max(512),
    })
    .strict(),
  "hygiene.propose": z.union([
    z
      .object({
        action: z.literal("scan"),
        limit: z.number().int().positive().max(50).optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("correct"),
        factId: id,
        value: factValue,
        confidence: z.number().min(0).max(1).optional(),
        validAt: timestamp.nullable().optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("retract"),
        factId: id,
        reason: z.string().trim().min(1).max(512),
        duplicateProof: duplicateProof.optional(),
      })
      .strict()
      .superRefine((value, context) => {
        if (
          value.duplicateProof !== undefined &&
          value.factId !== value.duplicateProof.retracted.factId
        ) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Retraction fact must match duplicate proof",
          });
        }
      }),
    z
      .object({
        action: z.literal("merge"),
        sourceFactId: id,
        targetFactId: id,
      })
      .strict(),
  ]),
  "hygiene.preview": z.object({ proposalId: id }).strict(),
  "hygiene.commit": z
    .object({ proposalId: id, confirmationToken: token })
    .strict(),
};

const errorSchema = z
  .object({
    code: z.enum([
      "conflict",
      "handshake_required",
      "internal",
      "invalid_request",
      "method_not_found",
      "not_found",
      "operation_not_supported",
      "session_required",
      "session_unavailable",
      "stale_precondition",
      "temporarily_unavailable",
    ]),
    message: z.string().min(1).max(128),
    retryable: z.boolean(),
  })
  .strict();

const responseSchema = z.union([
  z
    .object({
      id: requestId,
      version: z.literal(NATIVE_APP_PROTOCOL_VERSION),
      result: JsonValueSchema,
    })
    .strict(),
  z
    .object({
      id: requestId,
      version: z.literal(NATIVE_APP_PROTOCOL_VERSION),
      error: errorSchema,
    })
    .strict(),
]);

const eventSchema = z.union([
  z
    .object({
      version: z.literal(NATIVE_APP_PROTOCOL_VERSION),
      event: z.literal("memory.changed"),
      spaceSession: token,
      payload: NativeAppMutationResultSchema,
    })
    .strict(),
  z
    .object({
      version: z.literal(NATIVE_APP_PROTOCOL_VERSION),
      event: z.literal("protocol.fatal"),
      payload: z
        .object({ code: z.enum(["invalid_frame", "output_failed"]) })
        .strict(),
    })
    .strict(),
]);

/** Strict runtime parser shared by the bridge and cross-language fixtures. */
export function parseNativeAppMethodParams(
  method: NativeAppMethod,
  value: unknown,
): Readonly<Record<string, JsonValue>> {
  if (!isBoundedNativeJson(value)) {
    throw new TypeError("Native app params exceed the JSON budget");
  }
  return paramsSchemas[method].parse(value) as Readonly<
    Record<string, JsonValue>
  >;
}

/** Strict, bounded runtime parser for one method's result DTO. */
export function parseNativeAppMethodResult(
  method: NativeAppMethod,
  value: unknown,
): JsonValue {
  if (!isBoundedNativeJson(value)) {
    throw new TypeError("Native app result exceeds the JSON budget");
  }
  const parsed = resultSchemas[method].parse(value) as JsonValue;
  if (encodedBytes(parsed) > MAX_FRAME_BYTES) {
    throw new TypeError("Native app result exceeds the frame bound");
  }
  return parsed;
}

export function parseNativeAppResponse(value: unknown): NativeAppResponse {
  assertBoundedFrame(
    value,
    framePayload(value, ["result", "error"]),
    "response",
  );
  return responseSchema.parse(value) as NativeAppResponse;
}

export function parseNativeAppEvent(value: unknown): NativeAppEvent {
  assertBoundedFrame(value, framePayload(value, ["payload"]), "event");
  return eventSchema.parse(value) as NativeAppEvent;
}

function encodedBytes(value: unknown): number {
  return encodedJsonBytes(value);
}

function hasAtMostNineFractionalDigits(value: string): boolean {
  const fraction = /T\d{2}:\d{2}:\d{2}\.(\d+)/u.exec(value)?.[1];
  return fraction === undefined || fraction.length <= 9;
}

function hasNativeTimestampShape(value: string): boolean {
  const match =
    /^(\d{4})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.exec(
      value,
    );
  return match !== null && match[1] !== "0000";
}

function hasValidTimestampOffset(value: string): boolean {
  if (value.endsWith("Z")) return true;
  const offset = /[+-](\d{2}):(\d{2})$/u.exec(value);
  if (offset === null) return false;
  const hours = Number(offset[1]);
  const minutes = Number(offset[2]);
  return minutes <= 59 && (hours < 18 || (hours === 18 && minutes === 0));
}

function assertBoundedFrame(
  frame: unknown,
  payload: unknown,
  kind: "event" | "response",
): void {
  if (!isBoundedNativeJson(payload) || encodedBytes(frame) > MAX_FRAME_BYTES) {
    throw new TypeError(`Native app ${kind} exceeds the JSON budget`);
  }
}

function framePayload(value: unknown, keys: readonly string[]): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return value;
  }
  const frame = value as Readonly<Record<string, unknown>>;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(frame, key)) return frame[key];
  }
  return value;
}
