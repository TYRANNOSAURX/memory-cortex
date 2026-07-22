import type {
  JsonValue,
  LedgerCommandEnvelope,
  LedgerStore,
  SingleWriter,
} from "@memory-cortex/contracts";
import {
  ledgerChainHashMaterial,
  ledgerPayloadHashMaterial,
} from "@memory-cortex/contracts";

import {
  assert,
  assertEqual,
  syntheticSpace,
  type ContractCase,
} from "./harness.js";

const SPACE_RESOURCE_NAMESPACE_DOMAIN =
  "memory-cortex:space-resource-namespace:v1";

export interface LedgerConformanceFactory {
  digestJson(value: JsonValue): Promise<string>;
  create(): {
    readonly ledger: LedgerStore;
    readonly writer: SingleWriter;
  };
}

export function ledgerConformance(
  factory: LedgerConformanceFactory,
): readonly ContractCase[] {
  return [
    {
      name: "ledger rows carry a recomputable canonical hash chain",
      run: async () => {
        const { ledger, writer } = factory.create();
        const space = syntheticSpace(39);
        const result = await writer.submit(
          space,
          factEnvelope("integrity", "integrity-value"),
        );
        assert(result.status === "applied", "fact assertion must apply");
        const rows = [];
        for await (const row of ledger.scan(space, { limit: 10 }))
          rows.push(row);
        assertEqual(rows.length, 1);
        const row = rows[0];
        assert(row !== undefined, "ledger row expected");
        const payloadHash = await factory.digestJson(
          ledgerPayloadHashMaterial(row.kind, row.payload),
        );
        assertEqual(row.previousChainHash, null);
        assertEqual(row.payloadHash, payloadHash);
        assertEqual(
          row.chainHash,
          await factory.digestJson(
            ledgerChainHashMaterial({
              previousChainHash: row.previousChainHash,
              sequence: row.sequence,
              kind: row.kind,
              payloadHash,
            }),
          ),
        );
        assertEqual(row.chainHash, result.chainHash);
      },
    },
    {
      name: "ledger persists facts and exact idempotent replay",
      run: async () => {
        const { ledger, writer } = factory.create();
        const space = syntheticSpace(1);
        const envelope = factEnvelope("one", "value-one");
        const applied = await writer.submit(space, envelope);
        assert(applied.status === "applied", "fact assertion must apply");
        const namespace = await expectedNamespace(factory, space.spaceId);
        const expectedFactId = expectedResourceId("fact", namespace, 1);
        assertEqual(applied.generatedResourceIds, [expectedFactId]);
        assertEqual(
          applied.revision,
          expectedResourceId("revision", namespace, 1),
        );
        const replay = await writer.submit(space, envelope);
        assertEqual(replay.status, "idempotent-replay");
        const read = await ledger.read(space, {
          type: "get-current-fact",
          entityId: "entity-one",
          path: "/profile",
          attribute: "label",
        });
        assert(read.type === "fact", "fact read result expected");
        assertEqual(read.fact?.factId, expectedFactId);
        assertEqual(
          read.fact?.factUuid,
          expectedResourceId("fact-uuid", namespace, 1),
        );
        assertEqual(read.fact?.value, { type: "string", value: "value-one" });
        const head = await ledger.read(space, { type: "get-chain-head" });
        assert(head.type === "chain-head", "chain head expected");
        assertEqual(
          head.revision,
          expectedResourceId("revision", namespace, 1),
        );
        const rows = [];
        for await (const row of ledger.scan(space, { limit: 10 }))
          rows.push(row);
        assertEqual(rows.length, 1);
      },
    },
    {
      name: "ledger resource identifiers cannot collide across spaces",
      run: async () => {
        const { ledger, writer } = factory.create();
        const leftSpace = syntheticSpace(44);
        const rightSpace = syntheticSpace(45);
        const [left, right] = await Promise.all([
          writer.submit(leftSpace, factEnvelope("space-left", "left")),
          writer.submit(rightSpace, factEnvelope("space-right", "right")),
        ]);
        assert(
          left.status === "applied" && right.status === "applied",
          "both space-local assertions must apply",
        );
        const [leftNamespace, rightNamespace] = await Promise.all([
          expectedNamespace(factory, leftSpace.spaceId),
          expectedNamespace(factory, rightSpace.spaceId),
        ]);
        const leftFactId = left.generatedResourceIds[0];
        const rightFactId = right.generatedResourceIds[0];
        assert(
          leftFactId !== undefined && rightFactId !== undefined,
          "both assertions must return a fact identifier",
        );
        assertEqual(leftFactId, expectedResourceId("fact", leftNamespace, 1));
        assertEqual(rightFactId, expectedResourceId("fact", rightNamespace, 1));
        assertEqual(
          left.revision,
          expectedResourceId("revision", leftNamespace, 1),
        );
        assertEqual(
          right.revision,
          expectedResourceId("revision", rightNamespace, 1),
        );
        assert(
          leftFactId !== rightFactId,
          "the same sequence in two spaces must not produce the same fact identifier",
        );
        assert(
          left.revision !== right.revision,
          "the same sequence in two spaces must not produce the same revision",
        );
        const foreign = await ledger.read(leftSpace, {
          type: "get-fact",
          factId: rightFactId,
        });
        assert(foreign.type === "fact", "fact read result expected");
        assertEqual(foreign.fact, null);
        const [leftStored, rightStored] = await Promise.all([
          ledger.read(leftSpace, { type: "get-fact", factId: leftFactId }),
          ledger.read(rightSpace, { type: "get-fact", factId: rightFactId }),
        ]);
        assert(
          leftStored.type === "fact" && rightStored.type === "fact",
          "space-local fact reads expected",
        );
        assertEqual(
          leftStored.fact?.factUuid,
          expectedResourceId("fact-uuid", leftNamespace, 1),
        );
        assertEqual(
          rightStored.fact?.factUuid,
          expectedResourceId("fact-uuid", rightNamespace, 1),
        );
      },
    },
    {
      name: "ledger rejects idempotency key collisions and preserves non-applied outcomes",
      run: async () => {
        const { writer } = factory.create();
        const space = syntheticSpace(40);
        const first = factEnvelope("collision", "first");
        assertEqual((await writer.submit(space, first)).status, "applied");
        const collision: LedgerCommandEnvelope = {
          ...factEnvelope("collision", "different"),
          commandId: "command-collision-different",
        };
        assertEqual((await writer.submit(space, collision)).status, "rejected");

        const stale = factEnvelope("stale-repeat", "stale", {
          expectedRevision: "revision:0",
        });
        assertEqual(
          (await writer.submit(space, stale)).status,
          "stale-precondition",
        );
        assertEqual(
          (await writer.submit(space, stale)).status,
          "stale-precondition",
        );
      },
    },
    {
      name: "ledger read results are defensive copies",
      run: async () => {
        const { ledger, writer } = factory.create();
        const space = syntheticSpace(41);
        const result = await writer.submit(
          space,
          factEnvelope("copy", "original"),
        );
        assert(result.status === "applied", "assertion must apply");
        const factId = result.generatedResourceIds[0];
        if (factId === undefined) throw new Error("Expected generated fact id");
        result.generatedResourceIds[0] = "mutated-result";
        const storedResult = await ledger.read(space, {
          type: "get-command-result",
          idempotencyKey: "idempotency-copy",
        });
        assert(
          storedResult.type === "command-result",
          "command result expected",
        );
        assertEqual(
          storedResult.result?.status === "applied"
            ? storedResult.result.generatedResourceIds[0]
            : null,
          factId,
        );
        if (storedResult.result?.status === "applied") {
          storedResult.result.generatedResourceIds[0] = "mutated-read-result";
        }
        const storedResultAgain = await ledger.read(space, {
          type: "get-command-result",
          idempotencyKey: "idempotency-copy",
        });
        assertEqual(
          storedResultAgain.type === "command-result" &&
            storedResultAgain.result?.status === "applied"
            ? storedResultAgain.result.generatedResourceIds[0]
            : null,
          factId,
        );
        const first = await ledger.read(space, { type: "get-fact", factId });
        assert(first.type === "fact" && first.fact !== null, "fact expected");
        first.fact.factId = "mutated-fact-id";
        if (first.fact.value?.type === "string")
          first.fact.value.value = "mutated";
        const second = await ledger.read(space, { type: "get-fact", factId });
        assert(second.type === "fact", "fact expected");
        assertEqual(second.fact?.factId, factId);
        assertEqual(second.fact?.value, { type: "string", value: "original" });
      },
    },
    {
      name: "ledger rejects concurrent stale revisions through single writer",
      run: async () => {
        const { ledger, writer } = factory.create();
        const space = syntheticSpace(2);
        const first = await writer.submit(
          space,
          factEnvelope("initial", "base"),
        );
        assert(first.status === "applied", "initial assertion must apply");
        const expectedRevision = first.revision;
        const [left, right] = await Promise.all([
          writer.submit(
            space,
            factEnvelope("left", "left", { expectedRevision }),
          ),
          writer.submit(
            space,
            factEnvelope("right", "right", { expectedRevision }),
          ),
        ]);
        assertEqual([left.status, right.status].sort(), [
          "applied",
          "stale-precondition",
        ]);
        const head = await ledger.read(space, { type: "get-chain-head" });
        assert(head.type === "chain-head", "chain head expected");
        assertEqual(head.sequence, 2);
      },
    },
    {
      name: "ledger atomically deduplicates concurrent empty-chain assertions",
      run: async () => {
        const { ledger, writer } = factory.create();
        const space = syntheticSpace(42);
        const dedupeFingerprint = "sha256:same-observation";
        const [left, right] = await Promise.all([
          writer.submit(
            space,
            factEnvelope("duplicate-left", "same", { dedupeFingerprint }),
          ),
          writer.submit(
            space,
            factEnvelope("duplicate-right", "same", { dedupeFingerprint }),
          ),
        ]);
        assertEqual([left.status, right.status].sort(), [
          "applied",
          "duplicate",
        ]);
        const applied = left.status === "applied" ? left : right;
        const duplicate = left.status === "duplicate" ? left : right;
        assert(
          applied.status === "applied" && duplicate.status === "duplicate",
          "one applied and one duplicate result expected",
        );
        assertEqual(
          duplicate.existingResourceId,
          applied.generatedResourceIds[0],
        );
        assertEqual(duplicate.dedupeFingerprint, dedupeFingerprint);
        const stored = await ledger.read(space, {
          type: "get-fact",
          factId: duplicate.existingResourceId,
        });
        assert(stored.type === "fact", "fact result expected");
        assertEqual(stored.fact?.dedupeFingerprint, dedupeFingerprint);
        const rows = [];
        for await (const row of ledger.scan(space, { limit: 10 }))
          rows.push(row);
        assertEqual(rows.length, 1);
      },
    },
    {
      name: "ledger retains dedupe fingerprints across fact history",
      run: async () => {
        const { ledger, writer } = factory.create();
        const space = syntheticSpace(43);
        const historicalFingerprint = "sha256:historical-observation";
        const historical = await writer.submit(
          space,
          factEnvelope("historical", "old", {
            dedupeFingerprint: historicalFingerprint,
          }),
        );
        assert(historical.status === "applied", "historical fact must apply");
        const current = await writer.submit(
          space,
          factEnvelope("new-observation", "new"),
        );
        assert(current.status === "applied", "new observation must apply");
        const retry = await writer.submit(
          space,
          factEnvelope("historical-retry", "old", {
            dedupeFingerprint: historicalFingerprint,
          }),
        );
        assert(retry.status === "duplicate", "historical retry must dedupe");
        assertEqual(
          retry.existingResourceId,
          historical.generatedResourceIds[0],
        );
        const rows = [];
        for await (const row of ledger.scan(space, { limit: 10 }))
          rows.push(row);
        assertEqual(rows.length, 2);
      },
    },
    {
      name: "ledger atomically records source manifest and desired work",
      run: async () => {
        const { ledger, writer } = factory.create();
        const space = syntheticSpace(3);
        const rawEnvelope = {
          ...sourceEnvelope(),
          command: {
            type: "ingest-source-page",
            connectorInstanceId: "connector-instance",
            page: {
              events: [
                {
                  type: "upsert",
                  revision: "raw-revision",
                  document: {
                    external_id: "raw-external",
                    source: "synthetic",
                    timestamp: "2030-01-01T00:00:00.000Z",
                    body: "RAW_CONNECTOR_CANARY",
                    metadata: {},
                  },
                },
              ],
              checkpoint: {
                connectorId: "connector-instance",
                cursor: {
                  connectorId: "connector-instance",
                  position: { offset: 1 },
                  sequence: 1,
                },
                pageId: "raw-page",
                eventCount: 1,
                observedAt: "2030-01-01T00:00:00.000Z",
              },
            },
          },
        } as unknown as LedgerCommandEnvelope;
        assertEqual(
          (await writer.submit(space, rawEnvelope)).status,
          "rejected",
        );
        const afterRejected = [];
        for await (const row of ledger.scan(space, { limit: 10 }))
          afterRejected.push(row);
        assertEqual(afterRejected.length, 0);

        const result = await writer.submit(space, sourceEnvelope());
        assert(result.status === "applied", "source page must apply");
        const namespace = await expectedNamespace(factory, space.spaceId);
        const expectedIds = [
          expectedResourceId("source-manifest", namespace, 1),
          expectedResourceId("desired-work", namespace, 2),
          expectedResourceId("desired-work", namespace, 3),
        ];
        assertEqual(result.generatedResourceIds, expectedIds);
        assertEqual(
          result.revision,
          expectedResourceId("revision", namespace, 3),
        );
        const rows = [];
        for await (const row of ledger.scan(space, { limit: 10 }))
          rows.push(row);
        assertEqual(
          rows.map((row) => row.kind),
          ["source-manifest", "desired-work", "desired-work"],
        );
        assertEqual(
          rows.map((row) =>
            payloadResourceId(
              row.payload,
              row.kind === "source-manifest" ? "manifestId" : "workId",
            ),
          ),
          expectedIds,
        );
        assertEqual(rows.at(-1)?.chainHash, result.chainHash);
        const serializedRows = JSON.stringify(rows);
        assert(
          serializedRows.includes('"candidateCheckpoint"'),
          "candidate checkpoint must be durable replay state",
        );
        assert(
          serializedRows.includes('"storedText":"Sanitized source text."'),
          "sanitized chunk material must be durable",
        );
        assert(
          !serializedRows.includes('"document"') &&
            !serializedRows.includes('"body"') &&
            !serializedRows.includes("RAW_CONNECTOR_CANARY"),
          "raw connector shapes must never be persisted",
        );
      },
    },
    {
      name: "ledger records quarantine state without indexing work",
      run: async () => {
        const { ledger, writer } = factory.create();
        const space = syntheticSpace(4);
        const result = await writer.submit(space, quarantineEnvelope());
        assert(result.status === "applied", "quarantine page must apply");
        const namespace = await expectedNamespace(factory, space.spaceId);
        const expectedIds = [
          expectedResourceId("source-manifest", namespace, 1),
          expectedResourceId("audit", namespace, 2),
        ];
        assertEqual(result.generatedResourceIds, expectedIds);
        assertEqual(
          result.revision,
          expectedResourceId("revision", namespace, 2),
        );
        const rows = [];
        for await (const row of ledger.scan(space, { limit: 10 }))
          rows.push(row);
        assertEqual(
          rows.map((row) => row.kind),
          ["source-manifest", "audit"],
        );
        assertEqual(
          rows.map((row) =>
            payloadResourceId(
              row.payload,
              row.kind === "source-manifest" ? "manifestId" : "auditId",
            ),
          ),
          expectedIds,
        );
        const serializedRows = JSON.stringify(rows);
        assert(
          serializedRows.includes('"action":"quarantine-source"'),
          "quarantine must leave safe audit state",
        );
        assert(
          !serializedRows.includes('"desired-work"') &&
            !serializedRows.includes('"storedText"') &&
            !serializedRows.includes('"embeddingText"'),
          "quarantine must not enqueue indexing or embedding work",
        );
      },
    },
    {
      name: "ledger isolates rows and current facts by ambient space",
      run: async () => {
        const { ledger, writer } = factory.create();
        const left = syntheticSpace(10);
        const right = syntheticSpace(11);
        await writer.submit(left, factEnvelope("left-space", "private-left"));
        await writer.submit(
          right,
          factEnvelope("right-space", "private-right"),
        );
        const hidden = await ledger.read(right, {
          type: "get-current-fact",
          entityId: "entity-one",
          path: "/profile",
          attribute: "label",
        });
        assert(hidden.type === "fact", "fact read expected");
        assertEqual(hidden.fact?.value, {
          type: "string",
          value: "private-right",
        });
        const rows = [];
        for await (const row of ledger.scan(right, { limit: 10 }))
          rows.push(row);
        assertEqual(rows.length, 1);
      },
    },
  ];
}

async function expectedNamespace(
  factory: LedgerConformanceFactory,
  spaceId: string,
): Promise<string> {
  const digest = await factory.digestJson({
    domain: SPACE_RESOURCE_NAMESPACE_DOMAIN,
    spaceId,
  });
  const namespace = /^sha256:([a-f0-9]{64})$/u.exec(digest)?.[1];
  assert(
    namespace !== undefined,
    "canonical space namespace digest must be lowercase SHA-256",
  );
  return namespace;
}

function expectedResourceId(
  kind:
    | "audit"
    | "desired-work"
    | "fact"
    | "fact-uuid"
    | "revision"
    | "source-manifest",
  namespace: string,
  sequence: number,
): string {
  return `${kind}:${namespace}:${sequence}`;
}

function payloadResourceId(
  payload: JsonValue,
  key: "auditId" | "manifestId" | "workId",
): string {
  assert(
    typeof payload === "object" && payload !== null && !Array.isArray(payload),
    "ledger resource payload must be an object",
  );
  const record = payload as Readonly<Record<string, JsonValue>>;
  const resourceId = record[key];
  assert(typeof resourceId === "string", `ledger payload ${key} is required`);
  return resourceId;
}

function factEnvelope(
  suffix: string,
  value: string,
  options: {
    readonly expectedRevision?: string;
    readonly dedupeFingerprint?: string;
  } = {},
): LedgerCommandEnvelope {
  return {
    protocolVersion: 1,
    commandId: `command-${suffix}`,
    idempotencyKey: `idempotency-${suffix}`,
    ...(options.expectedRevision === undefined
      ? {}
      : { expectedRevision: options.expectedRevision }),
    issuedAt: "2030-01-01T00:00:00.000Z",
    command: {
      type: "assert-fact",
      fact: {
        entityId: "entity-one",
        path: "/profile",
        attribute: "label",
        value: { type: "string", value },
      },
      provenance: {
        kind: "interactive",
        sourceId: `source-${suffix}`,
        observedAt: "2030-01-01T00:00:00.000Z",
      },
      dedupeFingerprint:
        options.dedupeFingerprint ?? `sha256:observation-${suffix}`,
    },
  };
}

function sourceEnvelope(): LedgerCommandEnvelope {
  return {
    protocolVersion: 1,
    commandId: "command-source-page",
    idempotencyKey: "idempotency-source-page",
    issuedAt: "2030-01-01T00:00:00.000Z",
    command: {
      type: "ingest-source-page",
      connectorInstanceId: "connector-instance",
      commit: {
        formatVersion: 1,
        changes: [
          {
            type: "upsert",
            manifest: {
              externalId: "external-a",
              source: "synthetic",
              revision: "revision-a",
              sourceTimestamp: "2030-01-01T00:00:00.000Z",
              observedAt: "2030-01-01T00:00:00.000Z",
              contentHash: "sha256:sanitized-source",
              generation: 1,
              metadata: {},
              chunkIds: ["chunk-a"],
            },
            chunks: [
              {
                chunkId: "chunk-a",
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
            type: "delete",
            externalId: "external-b",
            revision: "revision-b",
            observedAt: "2030-01-01T00:00:00.000Z",
            generation: 2,
          },
        ],
        candidateCheckpoint: {
          connectorId: "connector-instance",
          cursor: {
            connectorId: "connector-instance",
            position: { offset: 2 },
            sequence: 2,
          },
          pageId: "page-one",
          eventCount: 2,
          observedAt: "2030-01-01T00:00:00.000Z",
        },
      },
    },
  };
}

function quarantineEnvelope(): LedgerCommandEnvelope {
  return {
    protocolVersion: 1,
    commandId: "command-quarantine-page",
    idempotencyKey: "idempotency-quarantine-page",
    issuedAt: "2030-01-01T00:00:00.000Z",
    command: {
      type: "ingest-source-page",
      connectorInstanceId: "connector-instance",
      commit: {
        formatVersion: 1,
        changes: [
          {
            type: "quarantined",
            externalId: "external-quarantined",
            revision: "revision-quarantined",
            observedAt: "2030-01-01T00:00:00.000Z",
            generation: 1,
            reasonCode: "secret-detected",
            categoryCodes: ["body"],
          },
        ],
        candidateCheckpoint: {
          connectorId: "connector-instance",
          cursor: {
            connectorId: "connector-instance",
            position: { offset: 1 },
            sequence: 1,
          },
          pageId: "page-quarantine",
          eventCount: 1,
          observedAt: "2030-01-01T00:00:00.000Z",
        },
      },
    },
  };
}
