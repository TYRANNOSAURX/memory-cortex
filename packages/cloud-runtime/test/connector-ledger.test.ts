import {
  LedgerCommandEnvelopeSchema,
  createSpaceContext,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type SpaceContext,
} from "@memory-cortex/contracts";
import { describe, expect, it, vi } from "vitest";

import { CloudflareSpaceBudgetClient } from "../src/budget.js";
import {
  ProjectingSingleWriter,
  type CloudRuntimeCompositionEnvironment,
} from "../src/compose.js";
import {
  ConnectorLedgerSubmissionError,
  connectorLedgerResultResponse,
  executeConnectorLedgerSubmission,
} from "../src/connector-ledger.js";

const connector = space("connector", [
  "memory:write",
  "source:read",
  "source:manage",
]);

describe("connector ledger submission", () => {
  it("submits only an ingest-source-page envelope to the resolved connector space", async () => {
    const envelope = sourceEnvelope();
    const result = applied(envelope.commandId, connector.spaceId);
    const submit = vi.fn(async () => result);

    await expect(
      executeConnectorLedgerSubmission(
        {} as never,
        connector,
        request(envelope),
        { compose: () => ({ writer: { submit } }) },
      ),
    ).resolves.toEqual(result);
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith(connector, envelope);

    const response = connectorLedgerResultResponse(result);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      format: "memory-cortex/connector-ledger-result",
      version: 1,
      result,
    });
  });

  it("maps invalid or oversized writer results to a fixed submission failure", async () => {
    const canary = "provider-internal-error-canary";
    let failure: unknown;
    try {
      await executeConnectorLedgerSubmission(
        {} as never,
        connector,
        request(sourceEnvelope()),
        {
          compose: () => ({
            writer: {
              submit: async () => ({ providerError: canary }) as never,
            },
          }),
        },
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: "connector-ledger-submit-failed",
      status: 500,
    });
    expect(JSON.stringify(failure)).not.toContain(canary);

    const oversized = applied("oversized-result", connector.spaceId);
    if (oversized.status !== "applied") throw new Error("invalid fixture");
    expect(() =>
      connectorLedgerResultResponse({
        ...oversized,
        revision: "r".repeat(70_000),
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "connector-ledger-submit-failed",
        status: 500,
      }),
    );
  });

  it.each([
    ["interactive", ["memory:write", "source:manage"]],
    ["session-miner", ["memory:write", "source:manage"]],
    ["admin", ["memory:write", "source:manage", "operations:admin"]],
    ["connector", ["memory:write"]],
    ["connector", ["source:manage"]],
  ] as const)(
    "forbids %s or incomplete capability space before composition",
    async (authority, capabilities) => {
      let composed = false;
      await expect(
        executeConnectorLedgerSubmission(
          {} as never,
          space(authority, capabilities),
          request(sourceEnvelope()),
          {
            compose: () => {
              composed = true;
              throw new Error("must not compose");
            },
          },
        ),
      ).rejects.toMatchObject({
        code: "connector-ledger-forbidden",
        status: 403,
      });
      expect(composed).toBe(false);
    },
  );

  it("rejects command substitution and every payload identity or space field", async () => {
    const envelope = sourceEnvelope();
    const alternatives: unknown[] = [
      {
        ...request(envelope),
        spaceId: `spc-v1:${"f".repeat(64)}`,
      },
      {
        ...request(envelope),
        identity: { authority: "admin" },
      },
      {
        ...request(envelope),
        envelope: { ...envelope, spaceId: `spc-v1:${"e".repeat(64)}` },
      },
      request(assertEnvelope()),
    ];
    for (const alternative of alternatives) {
      let composed = false;
      await expect(
        executeConnectorLedgerSubmission({} as never, connector, alternative, {
          compose: () => {
            composed = true;
            throw new Error("must not compose");
          },
        }),
      ).rejects.toMatchObject({ code: "connector-ledger-invalid" });
      expect(composed).toBe(false);
    }
  });

  it.each(["manifest", "stored", "embedding", "chunk-metadata"] as const)(
    "rejects a %s secret finding before writer or provider composition",
    async (location) => {
      const canary = `api_key_${"z".repeat(32)}`;
      const envelope = sourceEnvelope({ location, canary });
      let composed = false;
      let failure: unknown;
      try {
        await executeConnectorLedgerSubmission(
          {} as never,
          connector,
          request(envelope),
          {
            compose: () => {
              composed = true;
              throw new Error(canary);
            },
          },
        );
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({
        code: "connector-ledger-source-rejected",
        status: 422,
      });
      expect(failure).toBeInstanceOf(ConnectorLedgerSubmissionError);
      expect(JSON.stringify(failure)).not.toContain(canary);
      expect(composed).toBe(false);
    },
  );

  it("rejects quarantined private-key material before composition", async () => {
    const privateKey = [
      "-----BEGIN ",
      "PRIVATE KEY-----\n",
      "synthetic-private-material\n",
      "-----END ",
      "PRIVATE KEY-----",
    ].join("");
    let composed = false;
    await expect(
      executeConnectorLedgerSubmission(
        {} as never,
        connector,
        request(sourceEnvelope({ location: "stored", canary: privateKey })),
        {
          compose: () => {
            composed = true;
            throw new Error("must not compose");
          },
        },
      ),
    ).rejects.toMatchObject({
      code: "connector-ledger-source-rejected",
      status: 422,
    });
    expect(composed).toBe(false);
  });

  it.each([
    "connector-id",
    "checkpoint-id",
    "checkpoint-page",
    "checkpoint-position",
    "manifest-external",
    "manifest-source",
    "manifest-revision",
    "manifest-hash",
    "chunk-id",
    "chunk-hash",
    "chunk-location",
    "delete-external",
    "delete-revision",
    "quarantine-external",
    "quarantine-revision",
  ] as const)(
    "rejects secret smuggling through source-derived %s fields",
    async (location) => {
      const canary = `api_key_${"q".repeat(32)}`;
      let composed = false;
      await expect(
        executeConnectorLedgerSubmission(
          {} as never,
          connector,
          request(sourceDerivedCanaryEnvelope(location, canary)),
          {
            compose: () => {
              composed = true;
              throw new Error("must not compose");
            },
          },
        ),
      ).rejects.toMatchObject({
        code: "connector-ledger-source-rejected",
        status: 422,
      });
      expect(composed).toBe(false);
    },
  );

  it("keeps identical idempotency keys isolated by ambient space and returns replay results", async () => {
    const first = connector;
    const second = createSpaceContext({
      spaceId: `spc-v1:${"2".repeat(64)}`,
      principalId: "connector-two",
      authority: "connector",
      capabilities: ["memory:write", "source:manage"],
    });
    const seen = new Set<string>();
    const compose = (
      _environment: CloudRuntimeCompositionEnvironment,
      target: SpaceContext,
    ) => ({
      writer: {
        async submit(_space: SpaceContext, envelope: LedgerCommandEnvelope) {
          const key = `${target.spaceId}:${envelope.idempotencyKey}`;
          if (seen.has(key)) return replay(envelope.commandId, target.spaceId);
          seen.add(key);
          return applied(envelope.commandId, target.spaceId);
        },
      },
    });
    const body = request(sourceEnvelope());
    const one = await executeConnectorLedgerSubmission(
      {} as never,
      first,
      body,
      { compose },
    );
    const two = await executeConnectorLedgerSubmission(
      {} as never,
      second,
      body,
      { compose },
    );
    const replayed = await executeConnectorLedgerSubmission(
      {} as never,
      first,
      body,
      { compose },
    );
    expect(one.status).toBe("applied");
    expect(two.status).toBe("applied");
    expect(replayed.status).toBe("idempotent-replay");
    expect(seen.size).toBe(2);
  });

  it("returns the durable result even when projection enqueue and reconcile are ambiguous", async () => {
    const envelope = sourceEnvelope();
    const result = applied(envelope.commandId, connector.spaceId);
    const writer = new ProjectingSingleWriter({
      space: connector,
      base: { submit: async () => result },
      budgets: new CloudflareSpaceBudgetClient({
        getByName: () => ({
          consumeSerialized: async () =>
            JSON.stringify({
              format: "memory-cortex/budget/v1",
              allowed: true,
              remaining: 9,
              retryAfterMs: 0,
            }),
        }),
      }),
      projections: {
        markPending: async () => {
          throw new Error("ambiguous projection enqueue");
        },
      } as never,
      generation: 1,
      reconciler: {
        reconcileSpace: async () => {
          throw new Error("ambiguous projection execution");
        },
      } as never,
    });
    await expect(
      executeConnectorLedgerSubmission(
        {} as never,
        connector,
        request(envelope),
        { compose: () => ({ writer }) },
      ),
    ).resolves.toEqual(result);
  });
});

function request(envelope: LedgerCommandEnvelope): {
  readonly format: "memory-cortex/connector-ledger";
  readonly version: 1;
  readonly envelope: LedgerCommandEnvelope;
} {
  return {
    format: "memory-cortex/connector-ledger",
    version: 1,
    envelope,
  };
}

function sourceEnvelope(secret?: {
  readonly location: "chunk-metadata" | "embedding" | "manifest" | "stored";
  readonly canary: string;
}): LedgerCommandEnvelope {
  const observedAt = "2030-01-01T00:00:00.000Z";
  const sourceHash = `sha256:${"a".repeat(64)}`;
  const revisionHash = `sha256:${"b".repeat(64)}`;
  const chunkHash = `sha256:${"c".repeat(64)}`;
  const checkpointHash = `sha256:${"d".repeat(64)}`;
  const chunkId = `chunk-sha256-${"e".repeat(57)}`;
  const storedText =
    secret?.location === "stored" ? secret.canary : "Sanitized source text.";
  const embeddingText =
    secret?.location === "embedding"
      ? secret.canary
      : `Synthetic context\n\n${storedText}`;
  return LedgerCommandEnvelopeSchema.parse({
    protocolVersion: 1,
    commandId: "connector-command-one",
    idempotencyKey: "connector-idempotency-one",
    issuedAt: observedAt,
    command: {
      type: "ingest-source-page",
      connectorInstanceId: "connector-one",
      commit: {
        formatVersion: 1,
        changes: [
          {
            type: "upsert",
            manifest: {
              externalId: `source:${sourceHash}`,
              source: "synthetic",
              revision: `revision:${revisionHash}`,
              sourceTimestamp: observedAt,
              observedAt,
              contentHash: sourceHash,
              generation: 1,
              metadata:
                secret?.location === "manifest"
                  ? { provider: { authorization: secret.canary } }
                  : { subject: "synthetic subject" },
              chunkIds: [chunkId],
            },
            chunks: [
              {
                chunkId,
                ordinal: 0,
                contentHash: chunkHash,
                storedText,
                embeddingText,
                location: { kind: "prose", start: 0, endExclusive: 22 },
                metadata:
                  secret?.location === "chunk-metadata"
                    ? { token: secret.canary }
                    : {},
              },
            ],
          },
        ],
        candidateCheckpoint: {
          connectorId: "connector-one",
          cursor: {
            connectorId: "connector-one",
            position: { digest: checkpointHash },
            sequence: 1,
          },
          pageId: `page:${checkpointHash}`,
          eventCount: 1,
          observedAt,
        },
      },
    },
  });
}

function assertEnvelope(): LedgerCommandEnvelope {
  return LedgerCommandEnvelopeSchema.parse({
    protocolVersion: 1,
    commandId: "assert-command",
    idempotencyKey: "assert-idempotency",
    issuedAt: "2030-01-01T00:00:00.000Z",
    command: {
      type: "assert-fact",
      fact: {
        entityId: "entity-one",
        path: "/profile",
        attribute: "decision",
        value: { type: "string", value: "synthetic" },
      },
      provenance: {
        kind: "interactive",
        sourceId: "source-one",
        observedAt: "2030-01-01T00:00:00.000Z",
      },
      dedupeFingerprint: "sha256:synthetic-assertion",
    },
  });
}

function sourceDerivedCanaryEnvelope(
  location:
    | "checkpoint-id"
    | "checkpoint-page"
    | "checkpoint-position"
    | "chunk-hash"
    | "chunk-id"
    | "chunk-location"
    | "connector-id"
    | "delete-external"
    | "delete-revision"
    | "manifest-external"
    | "manifest-hash"
    | "manifest-revision"
    | "manifest-source"
    | "quarantine-external"
    | "quarantine-revision",
  canary: string,
): LedgerCommandEnvelope {
  const raw = JSON.parse(JSON.stringify(sourceEnvelope())) as unknown;
  const root = mutableRecord(raw);
  const command = mutableRecord(root["command"]);
  const commit = mutableRecord(command["commit"]);
  const checkpoint = mutableRecord(commit["candidateCheckpoint"]);
  const cursor = mutableRecord(checkpoint["cursor"]);
  const changes = mutableArray(commit["changes"]);
  const upsert = mutableRecord(changes[0]);
  const manifest = mutableRecord(upsert["manifest"]);
  const chunks = mutableArray(upsert["chunks"]);
  const chunk = mutableRecord(chunks[0]);
  switch (location) {
    case "connector-id":
    case "checkpoint-id":
      command["connectorInstanceId"] = canary;
      checkpoint["connectorId"] = canary;
      cursor["connectorId"] = canary;
      break;
    case "checkpoint-page":
      checkpoint["pageId"] = canary;
      break;
    case "checkpoint-position":
      cursor["position"] = { digest: canary };
      break;
    case "manifest-external":
      manifest["externalId"] = canary;
      break;
    case "manifest-source":
      manifest["source"] = canary;
      break;
    case "manifest-revision":
      manifest["revision"] = canary;
      break;
    case "manifest-hash":
      manifest["contentHash"] = canary;
      break;
    case "chunk-id":
      manifest["chunkIds"] = [canary];
      chunk["chunkId"] = canary;
      break;
    case "chunk-hash":
      chunk["contentHash"] = canary;
      break;
    case "chunk-location":
      chunk["location"] = { kind: "prose", label: canary };
      break;
    case "delete-external":
    case "delete-revision":
      changes[0] = {
        type: "delete",
        externalId:
          location === "delete-external"
            ? canary
            : `source:sha256:${"a".repeat(64)}`,
        revision:
          location === "delete-revision"
            ? canary
            : `revision:sha256:${"b".repeat(64)}`,
        observedAt: "2030-01-01T00:00:00.000Z",
        generation: 1,
      };
      break;
    case "quarantine-external":
    case "quarantine-revision":
      changes[0] = {
        type: "quarantined",
        externalId:
          location === "quarantine-external"
            ? canary
            : `source:sha256:${"a".repeat(64)}`,
        revision:
          location === "quarantine-revision"
            ? canary
            : `revision:sha256:${"b".repeat(64)}`,
        observedAt: "2030-01-01T00:00:00.000Z",
        generation: 1,
        reasonCode: "secret-detected",
        categoryCodes: ["metadata"],
      };
      break;
  }
  return LedgerCommandEnvelopeSchema.parse(root);
}

function mutableRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new TypeError("Synthetic envelope fixture is invalid");
  return value as Record<string, unknown>;
}

function mutableArray(value: unknown): unknown[] {
  if (!Array.isArray(value))
    throw new TypeError("Synthetic envelope fixture is invalid");
  return value;
}

function applied(commandId: string, suffix: string): LedgerCommandResult {
  return {
    protocolVersion: 1,
    status: "applied",
    commandId,
    revision: `revision-${suffix}`,
    chainSequence: 1,
    chainHash: "sha256:synthetic-chain",
    generatedResourceIds: ["source-manifest-one"],
  };
}

function replay(commandId: string, suffix: string): LedgerCommandResult {
  return {
    protocolVersion: 1,
    status: "idempotent-replay",
    commandId,
    revision: `revision-${suffix}`,
  };
}

function space(
  authority: "admin" | "connector" | "interactive" | "session-miner",
  capabilities: readonly (
    "memory:write" | "operations:admin" | "source:manage" | "source:read"
  )[],
): SpaceContext {
  return createSpaceContext({
    spaceId: `spc-v1:${"1".repeat(64)}`,
    principalId: `principal-${authority}`,
    authority,
    capabilities,
  });
}
