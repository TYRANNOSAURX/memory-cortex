import {
  ConnectorCheckpointSchema,
  ConnectorManifestSchema,
  LedgerCommandEnvelopeSchema,
  SourceEventSchema,
  TimestampSchema,
  assertSpaceContext,
  type ConnectorCheckpoint,
  type ConnectorCursor,
  type JsonValue,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type SanitizedChunkDescriptor,
  type SanitizedSourceChangeDescriptor,
  type SanitizedSourcePageCommit,
  type SourceEvent,
  type SourceDoc,
  type SourcePage,
} from "@memory-cortex/contracts";

import { prepareOutboundSource } from "../outbound.js";
import { ingestReplayCommitHashMaterial } from "./replay-identity.js";
import type {
  ChunkLocation,
  PreparedChunk,
  PreparedSourceManifest,
  ScrubScope,
  SourceMetadata,
  SourceMetadataValue,
} from "../types.js";
import {
  IngestServiceError,
  type IngestRunSummary,
  type IngestServiceDependencies,
  type IngestStopReason,
} from "./types.js";

const DEFAULT_MAX_SOURCE_CHARS = 2_000_000;
const DEFAULT_MAX_PAGES_PER_RUN = 100;
const MAX_CHECKPOINT_CHARACTERS = 4_000_000;
const MAX_CHECKPOINT_NODES = 100_000;
const MAX_CHECKPOINT_DEPTH = 24;
interface PageShell {
  readonly events: readonly unknown[];
  readonly checkpoint: ConnectorCheckpoint;
}

interface PreparedPage {
  readonly envelope: LedgerCommandEnvelope;
  readonly quarantined: number;
}

export class ConnectorIngestService {
  readonly #dependencies: IngestServiceDependencies;
  readonly #maxSourceChars: number;
  readonly #maxPagesPerRun: number;
  readonly #acceptedAt: string;

  constructor(dependencies: IngestServiceDependencies) {
    assertSpaceContext(dependencies.space);
    this.#dependencies = dependencies;
    this.#maxSourceChars =
      dependencies.maxSourceChars ?? DEFAULT_MAX_SOURCE_CHARS;
    this.#maxPagesPerRun =
      dependencies.maxPagesPerRun ?? DEFAULT_MAX_PAGES_PER_RUN;
    const acceptedAt = TimestampSchema.safeParse(dependencies.acceptedAt);
    if (!acceptedAt.success) {
      throw new IngestServiceError("invalid-configuration");
    }
    this.#acceptedAt = acceptedAt.data;
    if (
      !Number.isSafeInteger(this.#maxSourceChars) ||
      this.#maxSourceChars <= 0 ||
      !Number.isSafeInteger(this.#maxPagesPerRun) ||
      this.#maxPagesPerRun <= 0
    ) {
      throw new IngestServiceError("invalid-configuration");
    }
    const manifest = ConnectorManifestSchema.safeParse(
      dependencies.connector.manifest,
    );
    if (
      !manifest.success ||
      dependencies.connector.connectorType !== manifest.data.connectorType
    ) {
      throw new IngestServiceError("invalid-configuration");
    }
    if (
      dependencies.space.authority !== "connector" ||
      !dependencies.space.capabilities.has("source:read") ||
      !dependencies.space.capabilities.has("source:manage")
    ) {
      throw new IngestServiceError("invalid-configuration");
    }
  }

  async run(): Promise<IngestRunSummary> {
    this.#assertNotCancelled();
    const rawPrior = await this.#dependencies.connectorState.load(
      this.#dependencies.space,
      this.#dependencies.connector.instanceId,
    );
    this.#assertNotCancelled();
    const prior = this.#priorCheckpoint(rawPrior);
    let pagesCommitted = 0;
    let eventsCommitted = 0;
    let sourcesQuarantined = 0;
    let lastCheckpointSequence = prior?.cursor.sequence ?? null;
    let priorCursor = prior?.cursor ?? null;

    let pages: AsyncIterable<SourcePage>;
    try {
      pages = this.#dependencies.connector.poll(prior?.cursor ?? null, {
        cancellation: this.#dependencies.cancellation,
      });
    } catch {
      throw new IngestServiceError("connector-poll-failed");
    }

    try {
      for await (const untrustedPage of pages) {
        if (pagesCommitted >= this.#maxPagesPerRun) break;
        const page = this.#pageShell(untrustedPage);
        if (
          lastCheckpointSequence !== null &&
          page.checkpoint.cursor.sequence <= lastCheckpointSequence
        ) {
          throw new IngestServiceError("invalid-page");
        }
        const prepared = await this.#preparePage(page, priorCursor);
        const result = await this.#submit(prepared.envelope);
        const stopReason = nonDurableReason(result);
        if (stopReason !== null) {
          return {
            pagesCommitted,
            eventsCommitted,
            sourcesQuarantined,
            lastCheckpointSequence,
            stopReason,
          };
        }

        // This is the only cursor write. It follows a durable, replay-safe result.
        try {
          await this.#dependencies.connectorState.commit(
            this.#dependencies.space,
            page.checkpoint,
          );
        } catch {
          throw new IngestServiceError("checkpoint-commit-failed");
        }
        pagesCommitted += 1;
        eventsCommitted += page.events.length;
        sourcesQuarantined += prepared.quarantined;
        lastCheckpointSequence = page.checkpoint.cursor.sequence;
        priorCursor = page.checkpoint.cursor;
      }
    } catch (error) {
      if (error instanceof IngestServiceError) throw error;
      throw new IngestServiceError("connector-poll-failed");
    }

    return {
      pagesCommitted,
      eventsCommitted,
      sourcesQuarantined,
      lastCheckpointSequence,
    };
  }

  #pageShell(value: unknown): PageShell {
    if (!isRecord(value) || !Array.isArray(value["events"])) {
      throw new IngestServiceError("invalid-page");
    }
    const checkpoint = ConnectorCheckpointSchema.safeParse(value["checkpoint"]);
    if (!checkpoint.success) {
      throw new IngestServiceError("invalid-page");
    }
    if (
      checkpoint.data.connectorId !== this.#dependencies.connector.instanceId ||
      checkpoint.data.cursor.connectorId !==
        this.#dependencies.connector.instanceId ||
      checkpoint.data.eventCount !== value["events"].length
    ) {
      throw new IngestServiceError("invalid-page");
    }
    return { events: value["events"], checkpoint: checkpoint.data };
  }

  #priorCheckpoint(value: unknown): ConnectorCheckpoint | null {
    if (value === null) return null;
    const snapshot = snapshotCheckpoint(value);
    if (snapshot.status !== "accepted") {
      throw new IngestServiceError(
        snapshot.status === "too-large" ? "page-too-large" : "invalid-page",
      );
    }
    let parsed: ReturnType<typeof ConnectorCheckpointSchema.safeParse>;
    try {
      parsed = ConnectorCheckpointSchema.safeParse(snapshot.value);
    } catch {
      throw new IngestServiceError("invalid-page");
    }
    if (
      !parsed.success ||
      parsed.data.connectorId !== this.#dependencies.connector.instanceId ||
      parsed.data.cursor.connectorId !== this.#dependencies.connector.instanceId
    ) {
      throw new IngestServiceError("invalid-page");
    }
    return deepFreeze(parsed.data);
  }

  async #preparePage(
    page: PageShell,
    priorCursor: ConnectorCursor | null,
  ): Promise<PreparedPage> {
    try {
      const generation = page.checkpoint.cursor.sequence + 1;
      if (!Number.isSafeInteger(generation) || generation <= 0) {
        throw new IngestServiceError("invalid-page");
      }
      const changes: SanitizedSourceChangeDescriptor[] = [];
      let quarantined = 0;
      const parsedEvents = page.events.map((candidate) => {
        const result = SourceEventSchema.safeParse(candidate);
        return result.success ? result.data : null;
      });
      const duplicateIndices = duplicateExternalIdIndices(parsedEvents);
      for (const [index, event] of parsedEvents.entries()) {
        const change =
          event !== null && !duplicateIndices.has(index)
            ? await this.#prepareEvent(event, generation)
            : await this.#malformedEvent(page.checkpoint, generation, index);
        changes.push(change);
        if (change.type === "quarantined") quarantined += 1;
      }

      const checkpoint = await this.#ledgerCheckpoint(page.checkpoint);
      const commit: SanitizedSourcePageCommit = {
        formatVersion: 1,
        changes,
        candidateCheckpoint: checkpoint,
      };
      const digest = await this.#dependencies.hasher.digestJson(
        {
          kind: "ingest-source-page",
          connectorId: this.#dependencies.connector.instanceId,
          checkpointSequence: page.checkpoint.cursor.sequence,
          checkpointDigest: await this.#checkpointDigest(page.checkpoint),
          commit: ingestReplayCommitHashMaterial(commit),
        },
        "sha-256",
      );
      const transitionDigest = await this.#transitionDigest(priorCursor);
      const envelope = LedgerCommandEnvelopeSchema.parse({
        protocolVersion: 1,
        commandId: `ingest-command:${digest}`,
        idempotencyKey: `ingest-transition:${transitionDigest}`,
        issuedAt: this.#acceptedAt,
        command: {
          type: "ingest-source-page",
          connectorInstanceId: this.#dependencies.connector.instanceId,
          commit,
        },
      });
      return { envelope, quarantined };
    } catch (error) {
      if (error instanceof IngestServiceError) throw error;
      throw new IngestServiceError("page-preparation-failed");
    }
  }

  async #prepareEvent(
    event: SourceEvent,
    generation: number,
  ): Promise<SanitizedSourceChangeDescriptor> {
    if (event.type === "delete") {
      return {
        type: "delete",
        externalId: await this.#externalId(event.external_id),
        revision: await this.#revision(event.revision),
        observedAt: this.#acceptedAt,
        generation,
      };
    }

    const externalId = await this.#externalId(event.document.external_id);
    const revision = await this.#revision(event.revision);
    if (sourceChars(event.document) > this.#maxSourceChars) {
      return {
        type: "quarantined",
        externalId,
        revision,
        observedAt: this.#acceptedAt,
        generation,
        reasonCode: "oversized-source",
        categoryCodes: ["body"],
      };
    }

    const contextHeader = [
      event.document.source,
      event.document.subject,
      event.document.author,
    ]
      .filter((value): value is string => value !== undefined)
      .join("\n");
    const metadata: SourceMetadata = {
      connectorSource: event.document.source,
      sourceTimestamp: event.document.timestamp,
      ...(event.document.author === undefined
        ? {}
        : { author: event.document.author }),
      ...(event.document.recipients === undefined
        ? {}
        : { recipients: event.document.recipients }),
      ...(event.document.subject === undefined
        ? {}
        : { subject: event.document.subject }),
      provider: event.document.metadata as SourceMetadata,
    };
    const prepared = await prepareOutboundSource(
      {
        sourceId: event.document.external_id,
        filename: "connector-document.txt",
        ...(event.document.subject === undefined
          ? {}
          : { label: event.document.subject }),
        metadata,
        load: async () => ({
          kind: "prose",
          text: event.document.body,
          ...(contextHeader.length === 0 ? {} : { contextHeader }),
        }),
      },
      this.#dependencies.chunkOptions,
      this.#dependencies.hasher,
    );

    if (prepared.outcome !== "prepared") {
      return {
        type: "quarantined",
        externalId,
        revision,
        observedAt: this.#acceptedAt,
        generation,
        reasonCode:
          prepared.outcome === "denied" ? "policy-denied" : "secret-detected",
        categoryCodes:
          prepared.outcome === "denied"
            ? ["filename"]
            : quarantineCategories(prepared.findings.map((item) => item.scope)),
      };
    }

    return this.#upsert(
      prepared.manifest,
      prepared.chunks,
      externalId,
      revision,
      event.document.timestamp,
      this.#acceptedAt,
      generation,
    );
  }

  async #upsert(
    prepared: PreparedSourceManifest,
    chunks: readonly PreparedChunk[],
    externalId: string,
    revision: string,
    sourceTimestamp: string,
    observedAt: string,
    generation: number,
  ): Promise<SanitizedSourceChangeDescriptor> {
    const descriptors: SanitizedChunkDescriptor[] = [];
    for (const chunk of chunks) {
      descriptors.push({
        chunkId: chunk.id,
        ordinal: chunk.ordinal,
        contentHash: await this.#dependencies.hasher.digestJson(
          chunkAsJson(chunk),
          "sha-256",
        ),
        storedText: chunk.storedText,
        embeddingText: chunk.embeddingText,
        location: locationAsJson(chunk.location),
        metadata: {},
      });
    }
    const manifestMetadata: JsonValue = {
      filename: prepared.filename,
      kind: prepared.kind,
      ...(prepared.label === undefined ? {} : { label: prepared.label }),
      ...(prepared.errorSummary === undefined
        ? {}
        : { errorSummary: prepared.errorSummary }),
      source: prepared.metadata as JsonValue,
    };
    const source = prepared.metadata["connectorSource"];
    return {
      type: "upsert",
      manifest: {
        externalId,
        source: typeof source === "string" ? source : "connector-source",
        revision,
        sourceTimestamp,
        observedAt,
        contentHash: await this.#dependencies.hasher.digestJson(
          {
            manifest: manifestMetadata,
            chunks: descriptors as unknown as JsonValue,
          },
          "sha-256",
        ),
        generation,
        metadata: manifestMetadata as Record<string, JsonValue>,
        chunkIds: descriptors.map((chunk) => chunk.chunkId),
      },
      chunks: descriptors,
    };
  }

  async #malformedEvent(
    checkpoint: ConnectorCheckpoint,
    generation: number,
    index: number,
  ): Promise<SanitizedSourceChangeDescriptor> {
    const identity = await this.#dependencies.hasher.digestJson(
      {
        kind: "malformed-source-event",
        connectorId: this.#dependencies.connector.instanceId,
        checkpointDigest: await this.#checkpointDigest(checkpoint),
        index,
      },
      "sha-256",
    );
    return {
      type: "quarantined",
      externalId: `malformed-source:${identity}`,
      revision: `malformed-revision:${identity}`,
      observedAt: this.#acceptedAt,
      generation,
      reasonCode: "malformed-source",
      categoryCodes: ["structural"],
    };
  }

  async #ledgerCheckpoint(
    checkpoint: ConnectorCheckpoint,
  ): Promise<ConnectorCheckpoint> {
    const digest = await this.#checkpointDigest(checkpoint);
    return ConnectorCheckpointSchema.parse({
      connectorId: this.#dependencies.connector.instanceId,
      cursor: {
        connectorId: this.#dependencies.connector.instanceId,
        position: { digest },
        sequence: checkpoint.cursor.sequence,
      },
      pageId: `page:${digest}`,
      eventCount: checkpoint.eventCount,
      observedAt: this.#acceptedAt,
    });
  }

  async #checkpointDigest(checkpoint: ConnectorCheckpoint): Promise<string> {
    return this.#dependencies.hasher.digestJson(
      {
        connectorId: this.#dependencies.connector.instanceId,
        position: checkpoint.cursor.position,
        sequence: checkpoint.cursor.sequence,
        pageId: checkpoint.pageId,
        eventCount: checkpoint.eventCount,
        observedAt: checkpoint.observedAt,
      },
      "sha-256",
    );
  }

  async #transitionDigest(cursor: ConnectorCursor | null): Promise<string> {
    return this.#dependencies.hasher.digestJson(
      {
        kind: "ingest-source-transition",
        connectorId: this.#dependencies.connector.instanceId,
        priorCursor:
          cursor === null
            ? null
            : {
                connectorId: cursor.connectorId,
                position: cursor.position,
                sequence: cursor.sequence,
              },
      },
      "sha-256",
    );
  }

  async #externalId(value: string): Promise<string> {
    const digest = await this.#dependencies.hasher.digestJson(
      {
        kind: "connector-external-id",
        connectorId: this.#dependencies.connector.instanceId,
        value,
      },
      "sha-256",
    );
    return `source:${digest}`;
  }

  async #revision(value: string): Promise<string> {
    const digest = await this.#dependencies.hasher.digestJson(
      {
        kind: "connector-source-revision",
        connectorId: this.#dependencies.connector.instanceId,
        value,
      },
      "sha-256",
    );
    return `revision:${digest}`;
  }

  async #submit(envelope: LedgerCommandEnvelope): Promise<LedgerCommandResult> {
    this.#assertNotCancelled();
    try {
      return await this.#dependencies.writer.submit(
        this.#dependencies.space,
        envelope,
      );
    } catch {
      throw new IngestServiceError("writer-transport-ambiguous");
    }
  }

  #assertNotCancelled(): void {
    if (this.#dependencies.cancellation.cancelled) {
      throw new IngestServiceError("cancelled");
    }
  }
}

function nonDurableReason(
  result: LedgerCommandResult,
): IngestStopReason | null {
  switch (result.status) {
    case "applied":
    case "idempotent-replay":
    case "duplicate":
      return null;
    case "rejected":
      return "rejected";
    case "stale-precondition":
      return "stale-precondition";
  }
}

function sourceChars(document: SourceDoc): number {
  let total = document.body.length + document.external_id.length;
  total += document.source.length + document.timestamp.length;
  total += document.author?.length ?? 0;
  total += document.subject?.length ?? 0;
  for (const recipient of document.recipients ?? []) total += recipient.length;
  return total + metadataChars(document.metadata);
}

function metadataChars(value: SourceMetadataValue): number {
  if (typeof value === "string") return value.length;
  if (typeof value === "number" || typeof value === "boolean") return 8;
  if (value === null) return 4;
  if (Array.isArray(value)) {
    return value.reduce((total, item) => total + metadataChars(item), 0);
  }
  return Object.entries(value).reduce(
    (total, [key, item]) => total + key.length + metadataChars(item),
    0,
  );
}

function quarantineCategories(
  scopes: readonly ScrubScope[],
): (ScrubScope | "structural")[] {
  const unique = [...new Set(scopes)];
  return unique.length === 0 ? ["structural"] : unique;
}

function chunkAsJson(chunk: PreparedChunk): JsonValue {
  return {
    ordinal: chunk.ordinal,
    storedText: chunk.storedText,
    embeddingText: chunk.embeddingText,
    location: locationAsJson(chunk.location),
  };
}

function locationAsJson(location: ChunkLocation): JsonValue {
  if (location.kind === "table") {
    return {
      kind: "table",
      rows: location.rows.map((row) => ({
        rowIndex: row.rowIndex,
        start: row.start,
        endExclusive: row.endExclusive,
      })),
    };
  }
  return { ...location };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function duplicateExternalIdIndices(
  events: readonly (SourceEvent | null)[],
): ReadonlySet<number> {
  const firstById = new Map<string, number>();
  const duplicates = new Set<number>();
  for (const [index, event] of events.entries()) {
    if (event === null) continue;
    const externalId =
      event.type === "upsert" ? event.document.external_id : event.external_id;
    const first = firstById.get(externalId);
    if (first === undefined) {
      firstById.set(externalId, index);
      continue;
    }
    duplicates.add(first);
    duplicates.add(index);
  }
  return duplicates;
}

type CheckpointSnapshot =
  | { readonly status: "accepted"; readonly value: unknown }
  | { readonly status: "invalid" | "too-large" };

function snapshotCheckpoint(value: unknown): CheckpointSnapshot {
  const root: { value?: unknown } = {};
  const pending: {
    readonly value: unknown;
    readonly depth: number;
    readonly assign: (value: unknown) => void;
  }[] = [
    {
      value,
      depth: 0,
      assign: (snapshot) => {
        root.value = snapshot;
      },
    },
  ];
  const visited = new WeakSet<object>();
  let characters = 0;
  let nodes = 0;
  try {
    while (pending.length > 0) {
      const current = pending.pop();
      if (current === undefined) break;
      nodes += 1;
      if (
        nodes > MAX_CHECKPOINT_NODES ||
        current.depth > MAX_CHECKPOINT_DEPTH
      ) {
        return { status: "too-large" };
      }
      if (typeof current.value === "string") {
        characters += current.value.length;
        if (characters > MAX_CHECKPOINT_CHARACTERS) {
          return { status: "too-large" };
        }
        current.assign(current.value);
      } else if (Array.isArray(current.value)) {
        const length = current.value.length;
        if (
          visited.has(current.value) ||
          !Number.isSafeInteger(length) ||
          length < 0 ||
          length > MAX_CHECKPOINT_NODES - nodes - pending.length
        ) {
          return { status: "too-large" };
        }
        visited.add(current.value);
        const snapshot: unknown[] = new Array(length);
        current.assign(snapshot);
        for (let index = length - 1; index >= 0; index -= 1) {
          pending.push({
            value: current.value[index],
            depth: current.depth + 1,
            assign: (item) => {
              snapshot[index] = item;
            },
          });
        }
      } else if (current.value !== null && typeof current.value === "object") {
        if (visited.has(current.value)) return { status: "too-large" };
        visited.add(current.value);
        const prototype = Object.getPrototypeOf(current.value);
        if (prototype !== Object.prototype && prototype !== null) {
          return { status: "invalid" };
        }
        const snapshot: Record<string, unknown> = Object.create(null);
        current.assign(snapshot);
        const keys = Object.keys(current.value);
        if (keys.length > MAX_CHECKPOINT_NODES - nodes - pending.length) {
          return { status: "too-large" };
        }
        for (let index = keys.length - 1; index >= 0; index -= 1) {
          const key = keys[index];
          if (key === undefined) continue;
          characters += key.length;
          if (characters > MAX_CHECKPOINT_CHARACTERS) {
            return { status: "too-large" };
          }
          pending.push({
            value: (current.value as Readonly<Record<string, unknown>>)[key],
            depth: current.depth + 1,
            assign: (item) => {
              snapshot[key] = item;
            },
          });
        }
      } else {
        current.assign(current.value);
      }
    }
  } catch {
    return { status: "invalid" };
  }
  return { status: "accepted", value: root.value };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
