import { describe, expect, it } from "vitest";

import {
  createSpaceContext,
  type ConnectorCheckpoint,
  type ConnectorCursor,
  type ConnectorStateStore,
  type Hasher,
  type IncrementalHasher,
  type JsonValue,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type SingleWriter,
  type SourceConnector,
  type SourcePage,
  type SpaceContext,
} from "@memory-cortex/contracts";

import {
  ConnectorIngestService,
  IngestServiceError,
  type IngestServiceDependencies,
} from "../src/ingest/index.js";

const OBSERVED_AT = "2031-02-03T04:05:06.000Z";
const SPACE = createSpaceContext({
  spaceId: "space-synthetic",
  principalId: "connector-principal",
  authority: "connector",
  capabilities: ["source:read", "source:manage"],
});

class StableHasher implements Hasher {
  create(): IncrementalHasher {
    let aggregate = "";
    return {
      update(chunk: Uint8Array): void {
        aggregate += Array.from(chunk).join(",");
      },
      async digest(): Promise<string> {
        return hashText(aggregate);
      },
    };
  }

  async digestJson(value: JsonValue): Promise<string> {
    return hashText(canonical(value));
  }
}

class MemoryConnectorState implements ConnectorStateStore {
  checkpoint: ConnectorCheckpoint | null = null;
  readonly commits: ConnectorCheckpoint[] = [];
  failNextCommit = false;

  async load(): Promise<ConnectorCheckpoint | null> {
    return this.checkpoint;
  }

  async commit(
    _space: SpaceContext,
    checkpoint: ConnectorCheckpoint,
  ): Promise<void> {
    this.commits.push(checkpoint);
    if (this.failNextCommit) {
      this.failNextCommit = false;
      throw new Error("provider detail must not escape");
    }
    this.checkpoint = checkpoint;
  }
}

class RecordingWriter implements SingleWriter {
  readonly envelopes: LedgerCommandEnvelope[] = [];
  readonly firstByKey = new Map<string, LedgerCommandEnvelope>();
  durableEffects = 0;
  nextStatus: LedgerCommandResult["status"] | null = null;
  throwNext = false;

  async submit(
    _space: SpaceContext,
    envelope: LedgerCommandEnvelope,
  ): Promise<LedgerCommandResult> {
    this.envelopes.push(envelope);
    if (this.throwNext) {
      this.throwNext = false;
      throw new Error("transport included raw provider response");
    }
    const existing = this.firstByKey.get(envelope.idempotencyKey);
    if (existing !== undefined) {
      expect(envelope).toEqual(existing);
      return {
        protocolVersion: 1,
        status: "idempotent-replay",
        commandId: envelope.commandId,
        revision: "revision:1",
      };
    }
    this.firstByKey.set(envelope.idempotencyKey, envelope);

    const selected = this.nextStatus;
    this.nextStatus = null;
    if (selected === "rejected") {
      return {
        protocolVersion: 1,
        status: "rejected",
        commandId: envelope.commandId,
        error: {
          protocolVersion: 1,
          code: "invalid_request",
          message: "Synthetic refusal",
          retryable: false,
        },
      };
    }
    if (selected === "stale-precondition") {
      return {
        protocolVersion: 1,
        status: "stale-precondition",
        commandId: envelope.commandId,
        currentRevision: "revision:0",
      };
    }
    if (selected === "duplicate") {
      return {
        protocolVersion: 1,
        status: "duplicate",
        commandId: envelope.commandId,
        revision: "revision:1",
        existingResourceId: "source-page:1",
        dedupeFingerprint: "sha256:equivalent-page",
      };
    }
    this.durableEffects += 1;
    return {
      protocolVersion: 1,
      status: "applied",
      commandId: envelope.commandId,
      revision: "revision:1",
      chainSequence: this.durableEffects,
      chainHash: `sha256:chain-${this.durableEffects}`,
      generatedResourceIds: [],
    };
  }
}

function connector(
  pages: readonly SourcePage[],
  observedCursors: (ConnectorCursor | null)[] = [],
): SourceConnector {
  return {
    connectorType: "synthetic",
    instanceId: "connector-synthetic",
    manifest: {
      manifestVersion: 1,
      connectorType: "synthetic",
      sdkCompatibility: {
        minimum: "1.0.0",
        maximumExclusive: "2.0.0",
      },
      displayName: "Synthetic connector",
      capabilities: ["initial-sync", "incremental-sync", "deletes"],
      authType: "none",
      sourceKinds: ["document"],
      configuration: {
        schemaVersion: 1,
        jsonSchema: { type: "object", additionalProperties: false },
      },
    },
    async authenticate() {
      return { status: "ready", secretRefs: [], metadata: {} };
    },
    async *poll(cursorValue) {
      observedCursors.push(cursorValue);
      for (const page of pages) yield page;
    },
  };
}

function checkpoint(
  sequence: number,
  eventCount: number,
  position: JsonValue = { offset: sequence },
): ConnectorCheckpoint {
  return {
    connectorId: "connector-synthetic",
    cursor: {
      connectorId: "connector-synthetic",
      position,
      sequence,
    },
    pageId: `page-${sequence}`,
    eventCount,
    observedAt: OBSERVED_AT,
  };
}

function upsert(
  body: string,
  overrides: Record<string, unknown> = {},
): SourcePage["events"][number] {
  return {
    type: "upsert",
    revision: "source-revision-1",
    document: {
      external_id: "source-external-1",
      source: "synthetic-source",
      timestamp: OBSERVED_AT,
      subject: "Synthetic subject",
      body,
      metadata: {},
      ...overrides,
    },
  };
}

function page(
  sequence: number,
  events: readonly SourcePage["events"][number][],
  position?: JsonValue,
): SourcePage {
  return {
    events: [...events],
    checkpoint: checkpoint(sequence, events.length, position),
  };
}

function dependencies(
  sourceConnector: SourceConnector,
  state: MemoryConnectorState,
  writer: RecordingWriter,
  overrides: Partial<IngestServiceDependencies> = {},
): IngestServiceDependencies {
  return {
    space: SPACE,
    connector: sourceConnector,
    connectorState: state,
    writer,
    hasher: new StableHasher(),
    chunkOptions: {
      targetChars: 80,
      maxChars: 120,
      overlapChars: 8,
    },
    acceptedAt: OBSERVED_AT,
    cancellation: {
      cancelled: false,
      wait: () => new Promise<void>(() => undefined),
    },
    ...overrides,
  };
}

describe("connector ingest host", () => {
  it("commits sanitized upserts and deletes atomically before the raw checkpoint", async () => {
    const canaries = [generatedCanary(41), generatedCanary(42)];
    const upsertEvent = upsert(
      `Useful body. authorization: bearer ${canaries[0]} after secret.`,
      {
        metadata: { client_secret: canaries[1] },
      },
    );
    const deleteEvent: SourcePage["events"][number] = {
      type: "delete",
      external_id: "source-external-1",
      revision: "source-revision-2",
    };
    const cursorCanary = generatedCanary(43);
    const firstPage = page(1, [upsertEvent], {
      access_token: cursorCanary,
      offset: 2,
    });
    const secondPage = page(2, [deleteEvent]);
    const state = new MemoryConnectorState();
    const writer = new RecordingWriter();
    const result = await new ConnectorIngestService(
      dependencies(connector([firstPage, secondPage]), state, writer),
    ).run();

    expect(result).toEqual({
      pagesCommitted: 2,
      eventsCommitted: 2,
      sourcesQuarantined: 0,
      lastCheckpointSequence: 2,
    });
    expect(state.checkpoint).toEqual(secondPage.checkpoint);
    expect(writer.envelopes).toHaveLength(2);
    const serialized = JSON.stringify(writer.envelopes);
    for (const canary of canaries) expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain(cursorCanary);

    const firstCommand = writer.envelopes[0]?.command;
    const secondCommand = writer.envelopes[1]?.command;
    expect(firstCommand?.type).toBe("ingest-source-page");
    expect(secondCommand?.type).toBe("ingest-source-page");
    if (
      firstCommand?.type !== "ingest-source-page" ||
      secondCommand?.type !== "ingest-source-page"
    ) {
      return;
    }
    expect(firstCommand.commit.changes.map((change) => change.type)).toEqual([
      "upsert",
    ]);
    expect(secondCommand.commit.changes.map((change) => change.type)).toEqual([
      "delete",
    ]);
    const first = firstCommand.commit.changes[0];
    const second = secondCommand.commit.changes[0];
    if (first?.type !== "upsert" || second?.type !== "delete") return;
    expect(first.manifest.externalId).toBe(second.externalId);
    expect(
      first.chunks.some((chunk) => chunk.storedText.includes("Useful")),
    ).toBe(true);
    expect(firstCommand.commit.candidateCheckpoint.cursor.position).toEqual({
      digest: expect.stringMatching(/^sha256:/u),
    });
  });

  it("uses host acceptance time for audit fields while retaining provider time as source metadata", async () => {
    const acceptedAt = "2031-02-03T04:05:06.000Z";
    const providerObservedAt = "1970-01-01T00:00:00.000Z";
    const providerSourceAt = "2099-12-31T23:59:59.000Z";
    const raw = page(1, [
      upsert("A clean source body.", { timestamp: providerSourceAt }),
      {
        type: "delete",
        external_id: "deleted-source",
        revision: "deleted-revision",
      },
    ]);
    const sourcePage: SourcePage = {
      ...raw,
      checkpoint: { ...raw.checkpoint, observedAt: providerObservedAt },
    };
    const state = new MemoryConnectorState();
    const writer = new RecordingWriter();

    await new ConnectorIngestService(
      dependencies(connector([sourcePage]), state, writer, { acceptedAt }),
    ).run();

    const envelope = writer.envelopes[0];
    expect(envelope?.issuedAt).toBe(acceptedAt);
    expect(state.checkpoint?.observedAt).toBe(providerObservedAt);
    if (envelope?.command.type !== "ingest-source-page") return;
    expect(envelope.command.commit.candidateCheckpoint.observedAt).toBe(
      acceptedAt,
    );
    const [upsertChange, deleteChange] = envelope.command.commit.changes;
    expect(upsertChange?.type).toBe("upsert");
    expect(deleteChange).toMatchObject({
      type: "delete",
      observedAt: acceptedAt,
    });
    if (upsertChange?.type === "upsert") {
      expect(upsertChange.manifest.observedAt).toBe(acceptedAt);
      expect(upsertChange.manifest.sourceTimestamp).toBe(providerSourceAt);
    }
  });

  it("advances past fixed-code quarantine without creating indexable chunks", async () => {
    const marker = ["-----BEGIN ", "PRIVATE", " KEY-----"].join("");
    const endMarker = ["-----END ", "PRIVATE", " KEY-----"].join("");
    const keyBody = generatedCanary(71, 80).replaceAll("_", "A");
    const sourcePage = page(1, [upsert(`${marker}\n${keyBody}\n${endMarker}`)]);
    const state = new MemoryConnectorState();
    const writer = new RecordingWriter();

    const result = await new ConnectorIngestService(
      dependencies(connector([sourcePage]), state, writer),
    ).run();

    expect(result.sourcesQuarantined).toBe(1);
    expect(state.checkpoint?.cursor.sequence).toBe(1);
    const serialized = JSON.stringify(writer.envelopes[0]);
    expect(serialized).not.toContain(keyBody);
    const command = writer.envelopes[0]?.command;
    if (command?.type !== "ingest-source-page") return;
    expect(command.commit.changes).toEqual([
      expect.objectContaining({
        type: "quarantined",
        reasonCode: "secret-detected",
        categoryCodes: ["body"],
      }),
    ]);
    expect(serialized).not.toContain("chunks");
  });

  it("quarantines malformed and oversized events while preserving page progress", async () => {
    const malformed = {
      type: "upsert",
      revision: "malformed-revision",
      document: {
        external_id: "malformed-source",
        source: "synthetic-source",
        timestamp: OBSERVED_AT,
        body: 42,
        metadata: {},
      },
    } as unknown as SourcePage["events"][number];
    const oversizedBody = generatedCanary(88, 400);
    const sourcePage = page(1, [malformed, upsert(oversizedBody)]);
    const state = new MemoryConnectorState();
    const writer = new RecordingWriter();

    const result = await new ConnectorIngestService(
      dependencies(connector([sourcePage]), state, writer, {
        maxSourceChars: 120,
      }),
    ).run();

    expect(result).toMatchObject({
      pagesCommitted: 1,
      eventsCommitted: 2,
      sourcesQuarantined: 2,
    });
    expect(state.checkpoint?.cursor.sequence).toBe(1);
    const serialized = JSON.stringify(writer.envelopes[0]);
    expect(serialized).not.toContain(oversizedBody);
    const command = writer.envelopes[0]?.command;
    if (command?.type !== "ingest-source-page") return;
    expect(
      command.commit.changes.map((change) =>
        change.type === "quarantined" ? change.reasonCode : change.type,
      ),
    ).toEqual(["malformed-source", "oversized-source"]);
  });

  it("quarantines every event that repeats a logical external ID in one generation", async () => {
    const repeatedId = "source-external-duplicate";
    const sourcePage = page(1, [
      upsert("First clean body.", { external_id: repeatedId }),
      {
        type: "delete",
        external_id: repeatedId,
        revision: "source-revision-delete",
      },
      upsert("Independent clean body.", { external_id: "source-independent" }),
    ]);
    const state = new MemoryConnectorState();
    const writer = new RecordingWriter();

    const result = await new ConnectorIngestService(
      dependencies(connector([sourcePage]), state, writer),
    ).run();

    expect(result).toMatchObject({
      pagesCommitted: 1,
      eventsCommitted: 3,
      sourcesQuarantined: 2,
    });
    const command = writer.envelopes[0]?.command;
    if (command?.type !== "ingest-source-page") return;
    expect(command.commit.changes.map((change) => change.type)).toEqual([
      "quarantined",
      "quarantined",
      "upsert",
    ]);
    const quarantined = command.commit.changes.slice(0, 2);
    expect(
      quarantined.every(
        (change) =>
          change.type === "quarantined" &&
          change.reasonCode === "malformed-source" &&
          change.categoryCodes.includes("structural"),
      ),
    ).toBe(true);
    expect(quarantined[0]?.type).toBe("quarantined");
    expect(quarantined[1]?.type).toBe("quarantined");
    if (
      quarantined[0]?.type === "quarantined" &&
      quarantined[1]?.type === "quarantined"
    ) {
      expect(quarantined[0].externalId).not.toBe(quarantined[1].externalId);
    }
  });

  it("replays the identical envelope after the durable-write/checkpoint crash boundary", async () => {
    const sourcePage = page(1, [upsert("A clean source body.")]);
    const cursors: (ConnectorCursor | null)[] = [];
    const sourceConnector = connector([sourcePage], cursors);
    const state = new MemoryConnectorState();
    state.failNextCommit = true;
    const writer = new RecordingWriter();
    const service = new ConnectorIngestService(
      dependencies(sourceConnector, state, writer),
    );

    await expect(service.run()).rejects.toMatchObject({
      code: "checkpoint-commit-failed",
      message: "Connector checkpoint commit failed",
    });
    expect(state.checkpoint).toBeNull();
    expect(writer.durableEffects).toBe(1);

    const retry = await service.run();
    expect(retry.pagesCommitted).toBe(1);
    expect(state.checkpoint?.cursor.sequence).toBe(1);
    expect(writer.durableEffects).toBe(1);
    expect(writer.envelopes).toHaveLength(2);
    expect(writer.envelopes[1]).toEqual(writer.envelopes[0]);
    expect(cursors).toEqual([null, null]);
  });

  it("uses one durable transition key for changed replay content", async () => {
    const firstWriter = new RecordingWriter();
    const changedWriter = new RecordingWriter();
    await new ConnectorIngestService(
      dependencies(
        connector([page(1, [upsert("First replay body.")])]),
        new MemoryConnectorState(),
        firstWriter,
      ),
    ).run();
    await new ConnectorIngestService(
      dependencies(
        connector([
          page(1, [
            upsert("Changed replay body.", {
              revision: "changed-revision",
            }),
          ]),
        ]),
        new MemoryConnectorState(),
        changedWriter,
      ),
    ).run();

    const first = firstWriter.envelopes[0];
    const changed = changedWriter.envelopes[0];
    expect(changed?.idempotencyKey).toBe(first?.idempotencyKey);
    expect(changed?.commandId).not.toBe(first?.commandId);
  });

  it.each(["rejected", "stale-precondition"] as const)(
    "does not checkpoint a %s writer result",
    async (status) => {
      const state = new MemoryConnectorState();
      const writer = new RecordingWriter();
      writer.nextStatus = status;
      const result = await new ConnectorIngestService(
        dependencies(
          connector([page(1, [upsert("A clean source body.")])]),
          state,
          writer,
        ),
      ).run();

      expect(result.stopReason).toBe(status);
      expect(result.pagesCommitted).toBe(0);
      expect(state.checkpoint).toBeNull();
      expect(state.commits).toEqual([]);
    },
  );

  it("checkpoints an explicit duplicate-equivalent result", async () => {
    const state = new MemoryConnectorState();
    const writer = new RecordingWriter();
    writer.nextStatus = "duplicate";
    const result = await new ConnectorIngestService(
      dependencies(
        connector([page(1, [upsert("A clean source body.")])]),
        state,
        writer,
      ),
    ).run();

    expect(result.pagesCommitted).toBe(1);
    expect(state.checkpoint?.cursor.sequence).toBe(1);
  });

  it("keeps transport ambiguity fixed-code and leaves the checkpoint untouched", async () => {
    const secret = generatedCanary(101);
    const state = new MemoryConnectorState();
    const writer = new RecordingWriter();
    writer.throwNext = true;
    const service = new ConnectorIngestService(
      dependencies(
        connector([page(1, [upsert(`authorization: bearer ${secret}`)])]),
        state,
        writer,
      ),
    );

    let failure: unknown;
    try {
      await service.run();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(IngestServiceError);
    expect(failure).toMatchObject({
      code: "writer-transport-ambiguous",
      message: "Ingest page commit has an ambiguous transport result",
    });
    expect(JSON.stringify(failure)).not.toContain(secret);
    expect(state.checkpoint).toBeNull();
  });

  it("rejects stale connector sequences instead of moving a cursor backward", async () => {
    const state = new MemoryConnectorState();
    state.checkpoint = checkpoint(4, 0);
    const writer = new RecordingWriter();
    const service = new ConnectorIngestService(
      dependencies(connector([page(4, [])]), state, writer),
    );

    await expect(service.run()).rejects.toMatchObject({ code: "invalid-page" });
    expect(writer.envelopes).toEqual([]);
    expect(state.checkpoint.cursor.sequence).toBe(4);
  });

  it("rejects an invalid manifest or a connector principal without source management", () => {
    const state = new MemoryConnectorState();
    const writer = new RecordingWriter();
    const validConnector = connector([]);
    const insufficientSpace = createSpaceContext({
      spaceId: "space-synthetic",
      principalId: "connector-principal",
      authority: "connector",
      capabilities: ["source:read"],
    });
    expect(
      () =>
        new ConnectorIngestService(
          dependencies(validConnector, state, writer, {
            space: insufficientSpace,
          }),
        ),
    ).toThrowError(IngestServiceError);

    const invalidConnector = {
      ...validConnector,
      manifest: {
        ...validConnector.manifest,
        sdkCompatibility: {
          ...validConnector.manifest.sdkCompatibility,
          minimum: "",
        },
      },
    };
    expect(
      () =>
        new ConnectorIngestService(
          dependencies(invalidConnector, state, writer),
        ),
    ).toThrowError(IngestServiceError);
  });
});

function generatedCanary(seed: number, length = 48): string {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
  let state = seed >>> 0;
  let output = "";
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    output += alphabet[state % alphabet.length];
  }
  return output;
}

function canonical(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Readonly<Record<string, JsonValue>>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key] ?? null)}`)
    .join(",")}}`;
}

function hashText(value: string): string {
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return `sha256:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}
