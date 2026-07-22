import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  AssertFactRequestSchema,
  AuthStateSchema,
  LedgerCommandEnvelopeSchema,
  LedgerCommandResultSchema,
  LedgerRowSchema,
  MigrationPlanSchema,
  McpToolRequestSchema,
  SanitizedSourcePageCommitSchema,
  SearchRequestSchema,
  SecretRefSchema,
  SourcePageSchema,
  bindSecretStore,
  callJsonSingleWriter,
  createAuthenticatedPrincipal,
  createSpaceContext,
  ledgerChainHashMaterial,
  ledgerPayloadHashMaterial,
  type LedgerCommand,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type SecretRef,
  type SecretStore,
  type SpaceContext,
} from "../src/index.js";

const observedAt = "2026-01-02T03:04:05.000Z";

const provenance = {
  kind: "interactive" as const,
  sourceId: "synthetic-client",
  observedAt,
};

const fact = {
  entityId: "entity-1",
  path: "/profile",
  attribute: "preference",
  value: { type: "string" as const, value: "synthetic value" },
};

const sourcePage = {
  events: [
    {
      type: "upsert" as const,
      document: {
        external_id: "external-1",
        source: "synthetic",
        timestamp: observedAt,
        body: "synthetic body",
        metadata: {},
      },
      revision: "revision-1",
    },
    {
      type: "delete" as const,
      external_id: "external-2",
      revision: "revision-2",
    },
  ],
  checkpoint: {
    connectorId: "connector-1",
    cursor: {
      connectorId: "connector-1",
      position: { offset: 2 },
      sequence: 2,
    },
    pageId: "page-1",
    eventCount: 2,
    observedAt,
  },
};

const sanitizedCommit = {
  formatVersion: 1 as const,
  changes: [
    {
      type: "upsert" as const,
      manifest: {
        externalId: "external-1",
        source: "synthetic",
        revision: "revision-1",
        sourceTimestamp: observedAt,
        observedAt,
        contentHash: "sha256:sanitized-source",
        generation: 1,
        metadata: { subject: "synthetic subject" },
        chunkIds: ["chunk-1"],
      },
      chunks: [
        {
          chunkId: "chunk-1",
          ordinal: 0,
          contentHash: "sha256:sanitized-chunk",
          storedText: "Sanitized source text.",
          embeddingText: "Synthetic context\n\nSanitized source text.",
          location: { kind: "prose", start: 0, endExclusive: 22 },
          metadata: {},
        },
      ],
    },
    {
      type: "delete" as const,
      externalId: "external-2",
      revision: "revision-2",
      observedAt,
      generation: 2,
    },
  ],
  candidateCheckpoint: sourcePage.checkpoint,
};

const commands: readonly LedgerCommand[] = [
  {
    type: "assert-fact",
    fact,
    provenance,
    dedupeFingerprint: "sha256:observation-assert",
  },
  {
    type: "supersede-fact",
    currentFactId: "fact-1",
    fact,
    provenance,
    dedupeFingerprint: "sha256:observation-supersede",
  },
  {
    type: "retract-fact",
    currentFactId: "fact-1",
    reason: "synthetic retraction",
    provenance,
  },
  {
    type: "ingest-source-page",
    connectorInstanceId: "connector-1",
    commit: sanitizedCommit,
  },
  {
    type: "purge-source",
    connectorInstanceId: "connector-1",
    externalId: "external-1",
    reason: "synthetic purge",
  },
];

function envelope(
  command: LedgerCommand,
  index: number,
): LedgerCommandEnvelope {
  return {
    protocolVersion: 1,
    commandId: `command-${index}`,
    idempotencyKey: `idempotency-${index}`,
    issuedAt: observedAt,
    command,
  };
}

describe("ledger wire protocol", () => {
  it("freezes the canonical row-chain material and omits only a fact's embedded chain hash", () => {
    const factPayload = {
      factId: "fact-1",
      value: { type: "string", value: "synthetic" },
      chainHash: "sha256:embedded-result",
    };
    expect(ledgerPayloadHashMaterial("fact", factPayload)).toEqual({
      factId: "fact-1",
      value: { type: "string", value: "synthetic" },
    });
    expect(ledgerPayloadHashMaterial("audit", factPayload)).toEqual(
      factPayload,
    );
    expect(
      ledgerChainHashMaterial({
        previousChainHash: null,
        sequence: 1,
        kind: "fact",
        payloadHash: "sha256:payload",
      }),
    ).toEqual({
      protocolVersion: 1,
      previousChainHash: null,
      sequence: 1,
      kind: "fact",
      payloadHash: "sha256:payload",
    });
    expect(
      LedgerRowSchema.safeParse({
        sequence: 1,
        kind: "fact",
        payload: factPayload,
        chainHash: "sha256:chain",
      }).success,
    ).toBe(false);
    expect(
      LedgerRowSchema.safeParse({
        sequence: 1,
        kind: "fact",
        payload: {
          arbitrary: "not-a-fact",
          chainHash: "sha256:chain",
        },
        previousChainHash: null,
        payloadHash: "sha256:payload",
        chainHash: "sha256:chain",
      }).success,
    ).toBe(false);
  });

  it.each(
    commands.map(
      (command, index) => [command.type, envelope(command, index)] as const,
    ),
  )(
    "JSON round-trips the %s command through a fake remote writer",
    async (_type, request) => {
      const result = await callJsonSingleWriter(request, async (wire) => {
        const decoded = LedgerCommandEnvelopeSchema.parse(
          JSON.parse(wire) as unknown,
        );
        expect(Object.isFrozen(decoded)).toBe(true);
        expect(decoded).toEqual(request);
        const response: LedgerCommandResult = {
          protocolVersion: 1,
          status: "applied",
          commandId: decoded.commandId,
          revision: `revision-${decoded.commandId}`,
          chainSequence: 1,
          chainHash: "sha256:synthetic",
          generatedResourceIds: [],
        };
        return JSON.stringify(response);
      });

      expect(LedgerCommandResultSchema.parse(result).commandId).toBe(
        request.commandId,
      );
    },
  );

  it("rejects unversioned envelopes", () => {
    const { protocolVersion: _removed, ...unversioned } = envelope(
      commands[0]!,
      0,
    );
    expect(LedgerCommandEnvelopeSchema.safeParse(unversioned).success).toBe(
      false,
    );
  });

  it("keeps the server-authored dedupe fingerprint outside client fact bodies", () => {
    expect(
      AssertFactRequestSchema.safeParse({
        ...fact,
        dedupeFingerprint: "sha256:client-selected",
      }).success,
    ).toBe(false);
    expect(
      LedgerCommandResultSchema.parse({
        protocolVersion: 1,
        status: "duplicate",
        commandId: "command-duplicate",
        revision: "revision:1",
        existingResourceId: "fact:1",
        dedupeFingerprint: "sha256:server-computed",
      }),
    ).toMatchObject({
      status: "duplicate",
      existingResourceId: "fact:1",
    });
  });

  it("rejects raw connector pages at the ledger boundary", () => {
    const rawPageEnvelope = {
      ...envelope(commands[0]!, 20),
      command: {
        type: "ingest-source-page",
        connectorInstanceId: "connector-1",
        page: sourcePage,
      },
    };
    expect(LedgerCommandEnvelopeSchema.safeParse(rawPageEnvelope).success).toBe(
      false,
    );
  });

  it("rejects document and body fields inside sanitized commits", () => {
    const upsert = sanitizedCommit.changes[0];
    if (upsert?.type !== "upsert") throw new Error("upsert expected");
    const chunk = upsert.chunks[0];
    if (chunk === undefined) throw new Error("chunk expected");

    expect(
      SanitizedSourcePageCommitSchema.safeParse({
        ...sanitizedCommit,
        changes: [
          {
            ...upsert,
            document: sourcePage.events[0],
          },
        ],
        candidateCheckpoint: {
          ...sanitizedCommit.candidateCheckpoint,
          eventCount: 1,
        },
      }).success,
    ).toBe(false);
    expect(
      SanitizedSourcePageCommitSchema.safeParse({
        ...sanitizedCommit,
        changes: [
          {
            ...upsert,
            chunks: [{ ...chunk, body: "raw source body" }],
          },
        ],
        candidateCheckpoint: {
          ...sanitizedCommit.candidateCheckpoint,
          eventCount: 1,
        },
      }).success,
    ).toBe(false);
  });

  it("limits quarantine records to non-sensitive reason and category codes", () => {
    expect(
      SanitizedSourcePageCommitSchema.safeParse({
        formatVersion: 1,
        changes: [
          {
            type: "quarantined",
            externalId: "external-quarantined",
            revision: "revision-quarantined",
            observedAt,
            generation: 1,
            reasonCode: "secret-detected",
            categoryCodes: ["body"],
            message: "raw provider error must not cross the ledger boundary",
          },
        ],
        candidateCheckpoint: {
          ...sourcePage.checkpoint,
          eventCount: 1,
        },
      }).success,
    ).toBe(false);
    expect(
      SanitizedSourcePageCommitSchema.safeParse({
        formatVersion: 1,
        changes: [
          {
            type: "quarantined",
            externalId: "external-quarantined",
            revision: "revision-quarantined",
            observedAt,
            generation: 1,
            reasonCode: "provider included raw details",
            categoryCodes: ["body"],
          },
        ],
        candidateCheckpoint: {
          ...sourcePage.checkpoint,
          eventCount: 1,
        },
      }).success,
    ).toBe(false);
  });
});

describe("ambient identity boundary", () => {
  const forbiddenClaims = {
    spaceId: "attacker-selected-space",
    principalId: "attacker-selected-principal",
    authority: "interactive",
    capabilities: ["operations:admin"],
  };

  it.each([
    ["fact", AssertFactRequestSchema, { ...fact, ...forbiddenClaims }],
    [
      "search",
      SearchRequestSchema,
      { protocolVersion: 1, query: "synthetic", ...forbiddenClaims },
    ],
    [
      "command",
      LedgerCommandEnvelopeSchema,
      { ...envelope(commands[0]!, 0), ...forbiddenClaims },
    ],
    [
      "MCP",
      McpToolRequestSchema,
      {
        tool: "memory.assert_fact",
        arguments: { ...fact, ...forbiddenClaims },
      },
    ],
  ])(
    "rejects identity or space claims in %s client payloads",
    (_label, schema, payload) => {
      expect(schema.safeParse(payload).success).toBe(false);
    },
  );

  it("constructs immutable principals, contexts, and capability sets", () => {
    const principal = createAuthenticatedPrincipal({
      principalId: "principal-1",
      subject: "subject-1",
      authority: "interactive",
      capabilities: ["memory:read"],
    });
    const context = createSpaceContext({
      spaceId: "space-1",
      principalId: principal.principalId,
      authority: principal.authority,
      capabilities: [...principal.capabilities],
    });

    expect(Object.isFrozen(principal)).toBe(true);
    expect(Object.isFrozen(context)).toBe(true);
    expect(context.capabilities.has("memory:read")).toBe(true);
    expect(() =>
      (context.capabilities as Set<string>).add("operations:admin"),
    ).toThrow();
  });
});

describe("space-scoped secrets", () => {
  const context = createSpaceContext({
    spaceId: "space-1",
    principalId: "principal-1",
    authority: "connector",
    capabilities: ["source:manage"],
  });
  const ref: SecretRef = {
    connectorInstanceId: "connector-1",
    provider: "synthetic-provider",
    credentialVersion: 1,
    name: "refresh-token",
  };

  it("requires SpaceContext at the static and runtime bind boundary", async () => {
    const backend: SecretStore = {
      put: vi.fn(async () => undefined),
      get: vi.fn(async () => new Uint8Array([1, 2, 3])),
      delete: vi.fn(async () => undefined),
    };

    expectTypeOf(backend.get).parameter(0).toEqualTypeOf<SpaceContext>();
    expect(() => bindSecretStore(undefined as never, backend)).toThrow(
      "SpaceContext",
    );

    const scoped = bindSecretStore(context, backend);
    await expect(scoped.get(ref)).resolves.toEqual(new Uint8Array([1, 2, 3]));
    expect(backend.get).toHaveBeenCalledWith(context, ref);
  });

  it("rejects copied space claims and serialized secret values", () => {
    expect(
      SecretRefSchema.safeParse({ ...ref, spaceId: "space-2" }).success,
    ).toBe(false);
    expect(
      AuthStateSchema.safeParse({
        status: "ready",
        secretRefs: [ref],
        metadata: {},
        accessToken: "must-not-cross-wire-boundary",
      }).success,
    ).toBe(false);
  });
});

describe("connector checkpoint contract", () => {
  it("represents upserts, deletes, and a page-level checkpoint", () => {
    const parsed = SourcePageSchema.parse(sourcePage);
    expect(parsed.events.map((event) => event.type)).toEqual([
      "upsert",
      "delete",
    ]);
    expect(parsed.checkpoint.cursor.sequence).toBe(2);
  });

  it("rejects checkpoints that do not cover the entire page", () => {
    expect(
      SourcePageSchema.safeParse({
        ...sourcePage,
        checkpoint: { ...sourcePage.checkpoint, eventCount: 1 },
      }).success,
    ).toBe(false);
  });
});

describe("database migration contract", () => {
  it("requires one unique, checksummed step per version", () => {
    expect(
      MigrationPlanSchema.safeParse({
        fromVersion: 2,
        toVersion: 4,
        steps: [
          { id: "expand-v3", checksum: "sha256:expand-v3" },
          { id: "migrate-v4", checksum: "sha256:migrate-v4" },
        ],
      }).success,
    ).toBe(true);
    expect(
      MigrationPlanSchema.safeParse({
        fromVersion: 2,
        toVersion: 4,
        steps: [{ id: "expand-v3", checksum: "sha256:expand-v3" }],
      }).success,
    ).toBe(false);
    expect(
      MigrationPlanSchema.safeParse({
        fromVersion: 2,
        toVersion: 4,
        steps: [
          { id: "reused", checksum: "sha256:one" },
          { id: "reused", checksum: "sha256:two" },
        ],
      }).success,
    ).toBe(false);
  });
});
