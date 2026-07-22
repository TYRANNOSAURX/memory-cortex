import { describe, expect, it } from "vitest";

import {
  createSpaceContext,
  type AuthState,
  type Clock,
  type ConnectorCheckpoint,
  type ConnectorConfig,
  type ConnectorCursor,
  type ConnectorStateStore,
  type Hasher,
  type IncrementalHasher,
  type JsonValue,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type SingleWriter,
  type SourceConnector,
  SourceConnectorError,
  type SourcePage,
  type SpaceContext,
} from "@memory-cortex/contracts";

import {
  ConnectorHost,
  ConnectorHostError,
  type ConnectorCancellationSignal,
  type ConnectorHostDependencies,
  type ConnectorHostDiagnostic,
} from "../src/index.js";

const OBSERVED_AT = "2026-01-15T12:00:00.000Z";
const CONNECTOR_ID = "connector-synthetic";
const SPACE = createSpaceContext({
  spaceId: "space-synthetic",
  principalId: "connector-principal",
  authority: "connector",
  capabilities: ["source:read", "source:manage"],
});

class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }

  sleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, milliseconds);
    });
  }
}

class CancellationController implements ConnectorCancellationSignal {
  #cancelled = false;
  readonly #pending: Promise<void>;
  #resolve!: () => void;

  constructor() {
    this.#pending = new Promise<void>((resolve) => {
      this.#resolve = resolve;
    });
  }

  get cancelled(): boolean {
    return this.#cancelled;
  }

  wait(): Promise<void> {
    return this.#pending;
  }

  cancel(): void {
    if (this.#cancelled) return;
    this.#cancelled = true;
    this.#resolve();
  }
}

class StableHasher implements Hasher {
  create(): IncrementalHasher {
    let value = "";
    return {
      update(chunk) {
        value += Array.from(chunk).join(",");
      },
      async digest() {
        return hashText(value);
      },
    };
  }

  async digestJson(value: JsonValue): Promise<string> {
    return hashText(canonical(value));
  }
}

class CancellingHasher extends StableHasher {
  constructor(private readonly cancellation: CancellationController) {
    super();
  }

  override async digestJson(value: JsonValue): Promise<string> {
    this.cancellation.cancel();
    return super.digestJson(value);
  }
}

class MemoryState implements ConnectorStateStore {
  checkpoint: ConnectorCheckpoint | null = null;
  commits = 0;
  failCommits = 0;

  async load(
    _space: SpaceContext,
    _connectorId: string,
  ): Promise<ConnectorCheckpoint | null> {
    return this.checkpoint === null ? null : structuredClone(this.checkpoint);
  }

  async commit(
    _space: SpaceContext,
    checkpointValue: ConnectorCheckpoint,
  ): Promise<void> {
    this.commits += 1;
    if (this.failCommits > 0) {
      this.failCommits -= 1;
      throw new Error("checkpoint failure with provider-only detail");
    }
    this.checkpoint = structuredClone(checkpointValue);
  }
}

class IdempotentWriter implements SingleWriter {
  readonly envelopes: LedgerCommandEnvelope[] = [];
  readonly #applied = new Map<string, LedgerCommandResult>();
  durableEffects = 0;
  throwEveryTime: string | null = null;

  async submit(
    _space: SpaceContext,
    envelope: LedgerCommandEnvelope,
  ): Promise<LedgerCommandResult> {
    this.envelopes.push(structuredClone(envelope));
    if (this.throwEveryTime !== null) throw new Error(this.throwEveryTime);
    const prior = this.#applied.get(envelope.idempotencyKey);
    if (prior !== undefined) {
      return {
        protocolVersion: 1,
        status: "idempotent-replay",
        commandId: envelope.commandId,
        revision: "revision:1",
      };
    }
    this.durableEffects += 1;
    const applied: LedgerCommandResult = {
      protocolVersion: 1,
      status: "applied",
      commandId: envelope.commandId,
      revision: "revision:1",
      chainSequence: this.durableEffects,
      chainHash: `sha256:chain-${this.durableEffects}`,
      generatedResourceIds: [],
    };
    this.#applied.set(envelope.idempotencyKey, applied);
    return applied;
  }
}

function sourceConnector(
  poll: SourceConnector["poll"],
  authenticate: SourceConnector["authenticate"] = async () => ({
    status: "ready",
    secretRefs: [],
    metadata: {},
  }),
): SourceConnector {
  return {
    connectorType: "synthetic",
    instanceId: CONNECTOR_ID,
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
    authenticate,
    poll,
  };
}

function connectorFromPages(
  pages: readonly SourcePage[],
  cursors: (ConnectorCursor | null)[] = [],
  pulls?: { value: number },
): SourceConnector {
  return sourceConnector(async function* (cursor) {
    cursors.push(cursor);
    for (const item of pages) {
      if (pulls !== undefined) pulls.value += 1;
      yield item;
    }
  });
}

function checkpoint(sequence: number, eventCount: number): ConnectorCheckpoint {
  return {
    connectorId: CONNECTOR_ID,
    cursor: {
      connectorId: CONNECTOR_ID,
      position: { offset: sequence },
      sequence,
    },
    pageId: `page-${sequence}`,
    eventCount,
    observedAt: OBSERVED_AT,
  };
}

function page(
  sequence: number,
  body = "A clean synthetic source.",
): SourcePage {
  return {
    events: [
      {
        type: "upsert",
        revision: `revision-${sequence}`,
        document: {
          external_id: `external-${sequence}`,
          source: "synthetic-source",
          timestamp: OBSERVED_AT,
          subject: "Synthetic subject",
          body,
          metadata: {},
        },
      },
    ],
    checkpoint: checkpoint(sequence, 1),
  };
}

function dependencies(
  connector: SourceConnector,
  state: ConnectorStateStore = new MemoryState(),
  writer: SingleWriter = new IdempotentWriter(),
  overrides: Partial<ConnectorHostDependencies> = {},
): ConnectorHostDependencies {
  const { limits: limitOverrides, ...dependencyOverrides } = overrides;
  return {
    space: SPACE,
    connector,
    connectorState: state,
    writer,
    hasher: new StableHasher(),
    clock: new SystemClock(),
    chunkOptions: { targetChars: 80, maxChars: 120, overlapChars: 8 },
    limits: {
      maxAttempts: 1,
      initialBackoffMs: 1,
      maxBackoffMs: 2,
      pageTimeoutMs: 25,
      authenticationTimeoutMs: 25,
      runTimeoutMs: 500,
      ...limitOverrides,
    },
    ...dependencyOverrides,
  };
}

describe("connector host", () => {
  it("feeds bounded pages into core and never pulls beyond the page cap", async () => {
    const pulls = { value: 0 };
    const state = new MemoryState();
    const writer = new IdempotentWriter();
    const host = new ConnectorHost(
      dependencies(
        connectorFromPages([page(1), page(2)], [], pulls),
        state,
        writer,
        { limits: { maxPagesPerRun: 1 } },
      ),
    );

    await expect(host.run()).resolves.toMatchObject({
      pagesCommitted: 1,
      eventsCommitted: 1,
      lastCheckpointSequence: 1,
      attempts: 1,
    });
    expect(pulls.value).toBe(1);
    expect(state.checkpoint?.cursor.sequence).toBe(1);
    expect(writer.durableEffects).toBe(1);
  });

  it("replays a durably written page after checkpoint failure without duplicating its effect", async () => {
    const cursors: (ConnectorCursor | null)[] = [];
    const state = new MemoryState();
    state.failCommits = 1;
    const writer = new IdempotentWriter();
    const diagnostics: ConnectorHostDiagnostic[] = [];
    const host = new ConnectorHost(
      dependencies(connectorFromPages([page(1)], cursors), state, writer, {
        diagnosticSink: {
          record: (entry) => {
            diagnostics.push(entry);
          },
        },
        limits: { maxAttempts: 2 },
      }),
    );

    await expect(host.run()).resolves.toMatchObject({
      pagesCommitted: 1,
      attempts: 2,
    });
    expect(cursors).toEqual([null, null]);
    expect(writer.envelopes).toHaveLength(2);
    expect(writer.envelopes[1]).toEqual(writer.envelopes[0]);
    expect(writer.durableEffects).toBe(1);
    expect(state.checkpoint?.cursor.sequence).toBe(1);
    expect(diagnostics).toEqual([
      {
        phase: "poll",
        code: "checkpoint-unavailable",
        attempt: 1,
        disposition: "retry-scheduled",
        retryable: true,
      },
    ]);
  });

  it("enforces the event budget across all retry attempts", async () => {
    const state = new MemoryState();
    state.failCommits = 1;
    const writer = new IdempotentWriter();
    const host = new ConnectorHost(
      dependencies(connectorFromPages([page(1)]), state, writer, {
        limits: {
          maxAttempts: 2,
          maxEventsPerPage: 1,
          maxEventsPerRun: 1,
        },
      }),
    );

    await expect(host.run()).rejects.toMatchObject({
      code: "event-budget-exceeded",
      retryable: false,
    });
    expect(writer.durableEffects).toBe(1);
    expect(writer.envelopes).toHaveLength(1);
    expect(state.checkpoint).toBeNull();
  });

  it("does not reset the page budget when a retry starts", async () => {
    const state = new MemoryState();
    state.failCommits = 1;
    const host = new ConnectorHost(
      dependencies(connectorFromPages([page(1)]), state, undefined, {
        limits: { maxAttempts: 2, maxPagesPerRun: 1 },
      }),
    );

    await expect(host.run()).rejects.toMatchObject({
      code: "page-budget-exceeded",
      retryable: false,
    });
    expect(state.commits).toBe(1);
    expect(state.checkpoint).toBeNull();
  });

  it("dead-letters malformed pagination without moving past the last committed page", async () => {
    const state = new MemoryState();
    const duplicateSequence = {
      ...page(2),
      checkpoint: { ...checkpoint(1, 1), pageId: "another-page" },
    };
    const host = new ConnectorHost(
      dependencies(connectorFromPages([page(1), duplicateSequence]), state),
    );

    await expect(host.run()).rejects.toMatchObject({
      code: "page-invalid",
      retryable: false,
    });
    expect(state.checkpoint?.cursor.sequence).toBe(1);
  });

  it("enforces per-page and per-run event budgets before ingest", async () => {
    const oversized = page(1);
    const event = oversized.events[0]!;
    const rawPage = {
      events: [
        event,
        { ...structuredClone(event), revision: "revision-other" },
      ],
      checkpoint: checkpoint(1, 2),
    };
    const host = new ConnectorHost(
      dependencies(connectorFromPages([rawPage]), undefined, undefined, {
        limits: { maxEventsPerPage: 1, maxEventsPerRun: 1 },
      }),
    );

    await expect(host.run()).rejects.toMatchObject({
      code: "event-budget-exceeded",
      retryable: false,
    });
  });

  it("preflights nested page metadata before recursive contract parsing", async () => {
    const nested: Record<string, unknown> = {};
    let cursor = nested;
    for (let depth = 0; depth < 40; depth += 1) {
      const next: Record<string, unknown> = {};
      cursor["nested"] = next;
      cursor = next;
    }
    const nestedPage = page(1);
    const event = nestedPage.events[0]!;
    if (event.type !== "upsert") throw new Error("test fixture is invalid");
    const rawPage = {
      ...nestedPage,
      events: [
        {
          ...event,
          document: { ...event.document, metadata: nested },
        },
      ],
    } as SourcePage;
    const host = new ConnectorHost(
      dependencies(connectorFromPages([rawPage]), undefined, undefined, {
        limits: { maxJsonDepth: 8 },
      }),
    );

    await expect(host.run()).rejects.toMatchObject({
      code: "page-too-large",
      retryable: false,
    });
  });

  it.each([
    ["cyclic", cyclicCursorPosition()],
    ["deep", deepCursorPosition(40)],
    ["oversized", { token: "x".repeat(4_000_001) }],
    ["sparse", { values: new Array(1_000_000) }],
  ])(
    "preflights a %s stored cursor before recursive parsing or provider polling",
    async (_label, position) => {
      let pollCalls = 0;
      const state = new MemoryState();
      state.checkpoint = {
        ...checkpoint(0, 0),
        cursor: {
          connectorId: CONNECTOR_ID,
          position: position as JsonValue,
          sequence: 0,
        },
      };
      const host = new ConnectorHost(
        dependencies(
          sourceConnector(() => {
            pollCalls += 1;
            return emptyPages();
          }),
          state,
        ),
      );

      await expect(host.run()).rejects.toMatchObject({
        code: "page-too-large",
        retryable: false,
      });
      expect(pollCalls).toBe(0);
    },
  );

  it("snapshots and freezes a mutable stored cursor before provider code", async () => {
    let positionReads = 0;
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    const rawCursor = Object.defineProperty(
      {
        connectorId: CONNECTOR_ID,
        sequence: 0,
      },
      "position",
      {
        enumerable: true,
        get() {
          positionReads += 1;
          return positionReads === 1 ? { offset: 0 } : cyclic;
        },
      },
    ) as ConnectorCursor;
    const rawCheckpoint = {
      ...checkpoint(0, 0),
      cursor: rawCursor,
    };
    const state: ConnectorStateStore = {
      async load() {
        return rawCheckpoint;
      },
      async commit() {
        return;
      },
    };
    let providerCursor: ConnectorCursor | null | undefined;
    const connector = sourceConnector(async function* (cursor) {
      providerCursor = cursor;
      yield page(1);
    });
    const writer = new IdempotentWriter();

    await expect(
      new ConnectorHost(dependencies(connector, state, writer)).run(),
    ).resolves.toMatchObject({ pagesCommitted: 1 });
    expect(positionReads).toBe(1);
    expect(providerCursor).toMatchObject({ position: { offset: 0 } });
    expect(Object.isFrozen(providerCursor)).toBe(true);
    expect(Object.isFrozen(providerCursor?.position)).toBe(true);
    expect(writer.durableEffects).toBe(1);
  });

  it("does not yield a page when cancellation occurs during validation", async () => {
    const cancellation = new CancellationController();
    const state = new MemoryState();
    const writer = new IdempotentWriter();
    const valid = page(1);
    const hostile = Object.defineProperty(
      { checkpoint: valid.checkpoint },
      "events",
      {
        enumerable: true,
        get() {
          cancellation.cancel();
          return valid.events;
        },
      },
    ) as SourcePage;
    const host = new ConnectorHost(
      dependencies(connectorFromPages([hostile]), state, writer),
    );

    await expect(host.run({ cancellation })).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(writer.envelopes).toHaveLength(0);
    expect(state.commits).toBe(0);
  });

  it("does not submit after cancellation arrives during page preparation", async () => {
    const cancellation = new CancellationController();
    const state = new MemoryState();
    const writer = new IdempotentWriter();
    const host = new ConnectorHost(
      dependencies(connectorFromPages([page(1)]), state, writer, {
        hasher: new CancellingHasher(cancellation),
      }),
    );

    await expect(host.run({ cancellation })).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(writer.envelopes).toHaveLength(0);
    expect(state.commits).toBe(0);
  });

  it("times out a hung page and closes its iterator", async () => {
    let returned = 0;
    let providerCancellation: ConnectorCancellationSignal | undefined;
    const connector = sourceConnector((_cursor, context) => ({
      [Symbol.asyncIterator]() {
        providerCancellation = context.cancellation;
        return {
          next: () => new Promise<IteratorResult<SourcePage>>(() => undefined),
          return: async () => {
            returned += 1;
            return { done: true, value: undefined };
          },
        };
      },
    }));
    const host = new ConnectorHost(
      dependencies(connector, undefined, undefined, {
        limits: { pageTimeoutMs: 5 },
      }),
    );

    await expect(host.run()).rejects.toMatchObject({ code: "page-timeout" });
    expect(returned).toBe(1);
    expect(providerCancellation?.cancelled).toBe(true);
    await expect(providerCancellation!.wait()).resolves.toBeUndefined();
  });

  it("actively cancels a hung authentication operation on timeout", async () => {
    let providerCancellation: ConnectorCancellationSignal | undefined;
    const connector = sourceConnector(
      () => emptyPages(),
      async (context) => {
        providerCancellation = context.cancellation;
        return new Promise<AuthState>(() => undefined);
      },
    );
    const host = new ConnectorHost(
      dependencies(connector, undefined, undefined, {
        limits: { authenticationTimeoutMs: 5 },
      }),
    );

    await expect(
      host.authenticate({
        config: { connectorInstanceId: CONNECTOR_ID, settings: {} },
      }),
    ).rejects.toMatchObject({ code: "deadline-exceeded" });
    expect(providerCancellation?.cancelled).toBe(true);
    await expect(providerCancellation!.wait()).resolves.toBeUndefined();
  });

  it("honors pre-cancellation before requesting a provider page", async () => {
    let pollCalls = 0;
    const cancelled: ConnectorCancellationSignal = {
      cancelled: true,
      wait: async () => undefined,
    };
    const connector = sourceConnector(() => {
      pollCalls += 1;
      return (async function* () {
        yield page(1);
      })();
    });
    const host = new ConnectorHost(dependencies(connector));

    await expect(host.run({ cancellation: cancelled })).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(pollCalls).toBe(0);
  });

  it("requires a trusted connector SpaceContext before authentication or polling", () => {
    const connector = connectorFromPages([]);
    const interactive = createSpaceContext({
      spaceId: "space-synthetic",
      principalId: "interactive-principal",
      authority: "interactive",
      capabilities: ["source:read", "source:manage"],
    });
    expect(
      () =>
        new ConnectorHost(
          dependencies(connector, undefined, undefined, {
            space: interactive,
          }),
        ),
    ).toThrowError(expect.objectContaining({ code: "configuration-invalid" }));

    const forged = Object.freeze({
      spaceId: "space-synthetic",
      principalId: "connector-principal",
      authority: "connector" as const,
      capabilities: new Set(["source:read", "source:manage"]),
    }) as unknown as SpaceContext;
    expect(
      () =>
        new ConnectorHost(
          dependencies(connector, undefined, undefined, { space: forged }),
        ),
    ).toThrowError(expect.objectContaining({ code: "configuration-invalid" }));
  });

  it("keeps provider errors and raw page secrets out of errors and diagnostics", async () => {
    const canary = generatedCanary(44);
    const diagnostics: ConnectorHostDiagnostic[] = [];
    const connector = sourceConnector(() => failingPages(canary));
    const host = new ConnectorHost(
      dependencies(connector, undefined, undefined, {
        diagnosticSink: {
          record(entry) {
            diagnostics.push(entry);
            throw new Error(`diagnostic sink ${canary}`);
          },
        },
        limits: { maxAttempts: 2 },
      }),
    );

    let failure: unknown;
    try {
      await host.run();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ConnectorHostError);
    expect(failure).toMatchObject({ code: "provider-unavailable" });
    expect(JSON.stringify(failure)).not.toContain(canary);
    expect(JSON.stringify(diagnostics)).not.toContain(canary);
    expect(diagnostics).toHaveLength(2);
  });

  it("preserves a stable expired-cursor classification without retrying", async () => {
    let polls = 0;
    const connector = sourceConnector(() => ({
      [Symbol.asyncIterator]() {
        return {
          next: async (): Promise<IteratorResult<SourcePage>> => {
            polls += 1;
            throw new SourceConnectorError("cursor-expired", false);
          },
        };
      },
    }));
    const host = new ConnectorHost(
      dependencies(connector, undefined, undefined, {
        limits: { maxAttempts: 3 },
      }),
    );

    await expect(host.run()).rejects.toMatchObject({
      code: "cursor-expired",
      retryable: false,
    });
    expect(polls).toBe(1);
  });

  it("preserves cooperative connector cancellation without retrying", async () => {
    let polls = 0;
    const connector = sourceConnector(
      () =>
        ({
          [Symbol.asyncIterator]() {
            return {
              next: async (): Promise<IteratorResult<SourcePage>> => {
                polls += 1;
                throw new SourceConnectorError("cancelled", false);
              },
            };
          },
        }) satisfies AsyncIterable<SourcePage>,
    );
    const host = new ConnectorHost(
      dependencies(connector, undefined, undefined, {
        limits: { maxAttempts: 3 },
      }),
    );

    await expect(host.run()).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(polls).toBe(1);
  });

  it("preserves cooperative authentication cancellation", async () => {
    const connector = sourceConnector(
      () => emptyPages(),
      async () => {
        throw new SourceConnectorError("cancelled", false);
      },
    );
    const host = new ConnectorHost(dependencies(connector));

    await expect(
      host.authenticate({
        config: { connectorInstanceId: CONNECTOR_ID, settings: {} },
      }),
    ).rejects.toMatchObject({ code: "cancelled", retryable: false });
  });

  it("does not invoke authentication when host cancellation already won", async () => {
    let calls = 0;
    const connector = sourceConnector(
      () => emptyPages(),
      async () => {
        calls += 1;
        return { status: "ready", secretRefs: [], metadata: {} };
      },
    );
    const host = new ConnectorHost(dependencies(connector));
    const cancellation: ConnectorCancellationSignal = {
      cancelled: true,
      wait: async () => undefined,
    };

    await expect(
      host.authenticate(
        { config: { connectorInstanceId: CONNECTOR_ID, settings: {} } },
        { cancellation },
      ),
    ).rejects.toMatchObject({ code: "cancelled", retryable: false });
    expect(calls).toBe(0);
  });

  it("lets host cancellation win when authentication resolves in the same turn", async () => {
    const cancellation = new CancellationController();
    let providerCancellation: ConnectorCancellationSignal | undefined;
    const connector = sourceConnector(
      () => emptyPages(),
      async (context) => {
        providerCancellation = context.cancellation;
        cancellation.cancel();
        return { status: "ready", secretRefs: [], metadata: {} };
      },
    );
    const host = new ConnectorHost(dependencies(connector));

    await expect(
      host.authenticate(
        { config: { connectorInstanceId: CONNECTOR_ID, settings: {} } },
        { cancellation },
      ),
    ).rejects.toMatchObject({ code: "cancelled", retryable: false });
    expect(providerCancellation?.cancelled).toBe(true);
  });

  it("lets cancellation win when auth-state validation triggers it", async () => {
    const cancellation = new CancellationController();
    const connector = sourceConnector(
      () => emptyPages(),
      async () =>
        Object.defineProperty(
          { status: "ready", secretRefs: [], metadata: {} },
          "metadata",
          {
            enumerable: true,
            get() {
              cancellation.cancel();
              return {};
            },
          },
        ) as AuthState,
    );
    const host = new ConnectorHost(dependencies(connector));

    await expect(
      host.authenticate(
        { config: { connectorInstanceId: CONNECTOR_ID, settings: {} } },
        { cancellation },
      ),
    ).rejects.toMatchObject({ code: "cancelled", retryable: false });
  });

  it("lets same-turn cancellation override an authentication rejection", async () => {
    const cancellation = new CancellationController();
    const connector = sourceConnector(
      () => emptyPages(),
      async () => {
        cancellation.cancel();
        throw new SourceConnectorError("throttled", true, 250);
      },
    );
    const host = new ConnectorHost(dependencies(connector));

    await expect(
      host.authenticate(
        { config: { connectorInstanceId: CONNECTOR_ID, settings: {} } },
        { cancellation },
      ),
    ).rejects.toMatchObject({ code: "cancelled", retryable: false });
  });

  it("lets same-turn cancellation override an authentication deadline", async () => {
    const cancellation = new CancellationController();
    const clock: Clock = {
      now: () => new Date(OBSERVED_AT),
      sleep: async () => {
        cancellation.cancel();
      },
    };
    const connector = sourceConnector(
      () => emptyPages(),
      async () => new Promise<AuthState>(() => undefined),
    );
    const host = new ConnectorHost(
      dependencies(connector, undefined, undefined, { clock }),
    );

    await expect(
      host.authenticate(
        { config: { connectorInstanceId: CONNECTOR_ID, settings: {} } },
        { cancellation },
      ),
    ).rejects.toMatchObject({ code: "cancelled", retryable: false });
  });

  it("does not ingest or commit a page when cancellation wins as it resolves", async () => {
    const cancellation = new CancellationController();
    const state = new MemoryState();
    const writer = new IdempotentWriter();
    const connector = sourceConnector(() => ({
      [Symbol.asyncIterator]() {
        return {
          next: async (): Promise<IteratorResult<SourcePage>> => {
            cancellation.cancel();
            return { done: false, value: page(1) };
          },
          return: async () => ({ done: true, value: undefined }),
        };
      },
    }));
    const host = new ConnectorHost(dependencies(connector, state, writer));

    await expect(host.run({ cancellation })).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(writer.envelopes).toHaveLength(0);
    expect(state.commits).toBe(0);
    expect(state.checkpoint).toBeNull();
  });

  it("preserves stable authentication source failure policy", async () => {
    const connector = sourceConnector(
      () => emptyPages(),
      async () => {
        throw new SourceConnectorError("throttled", true, 250);
      },
    );
    const host = new ConnectorHost(dependencies(connector));

    await expect(
      host.authenticate({
        config: { connectorInstanceId: CONNECTOR_ID, settings: {} },
      }),
    ).rejects.toMatchObject({
      code: "throttled",
      retryable: true,
      retryAfterMs: 250,
    });
  });

  it("honors a stable throttling delay and retains only fixed diagnostics", async () => {
    let polls = 0;
    const diagnostics: ConnectorHostDiagnostic[] = [];
    const connector = sourceConnector(() =>
      (async function* () {
        polls += 1;
        if (polls === 1) {
          throw new SourceConnectorError("throttled", true, 3);
        }
        yield page(1);
      })(),
    );
    const host = new ConnectorHost(
      dependencies(connector, undefined, undefined, {
        diagnosticSink: {
          record(entry) {
            diagnostics.push(entry);
          },
        },
        limits: {
          maxAttempts: 2,
          initialBackoffMs: 1,
          maxBackoffMs: 10,
        },
      }),
    );

    await expect(host.run()).resolves.toMatchObject({
      attempts: 2,
      pagesCommitted: 1,
    });
    expect(polls).toBe(2);
    expect(diagnostics).toEqual([
      {
        phase: "poll",
        code: "throttled",
        attempt: 1,
        disposition: "retry-scheduled",
        retryable: true,
        retryAfterMs: 3,
      },
    ]);
  });

  it("keeps malformed raw page content out of the dead-letter diagnostic", async () => {
    const canary = generatedCanary(57);
    const diagnostics: ConnectorHostDiagnostic[] = [];
    const malformed = {
      events: [
        {
          type: "upsert",
          revision: "revision-malformed",
          document: {
            external_id: "external-malformed",
            source: "synthetic-source",
            timestamp: OBSERVED_AT,
            body: `authorization: bearer ${canary}`,
            metadata: {},
          },
        },
      ],
      checkpoint: checkpoint(1, 0),
    } as unknown as SourcePage;
    const host = new ConnectorHost(
      dependencies(connectorFromPages([malformed]), undefined, undefined, {
        diagnosticSink: {
          record: (entry) => {
            diagnostics.push(entry);
          },
        },
      }),
    );

    let failure: unknown;
    try {
      await host.run();
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "page-invalid" });
    expect(JSON.stringify(failure)).not.toContain(canary);
    expect(JSON.stringify(diagnostics)).not.toContain(canary);
  });

  it("snapshots a changing page getter exactly once", async () => {
    const canary = "private-page-getter-canary";
    const valid = page(1);
    let checkpointReads = 0;
    const hostile = Object.defineProperty(
      { events: valid.events },
      "checkpoint",
      {
        enumerable: true,
        get() {
          checkpointReads += 1;
          if (checkpointReads > 1) throw new Error(canary);
          return valid.checkpoint;
        },
      },
    ) as SourcePage;
    const host = new ConnectorHost(dependencies(connectorFromPages([hostile])));

    await expect(host.run()).resolves.toMatchObject({ pagesCommitted: 1 });
    expect(checkpointReads).toBe(1);
  });

  it("maps a throwing page getter to a fixed nonretryable validation error", async () => {
    const canary = "private-page-getter-canary";
    const hostile = Object.defineProperty(
      { events: page(1).events },
      "checkpoint",
      {
        enumerable: true,
        get(): never {
          throw new Error(canary);
        },
      },
    ) as SourcePage;
    const host = new ConnectorHost(dependencies(connectorFromPages([hostile])));

    let failure: unknown;
    try {
      await host.run();
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "page-invalid", retryable: false });
    expect(JSON.stringify(failure)).not.toContain(canary);
  });

  it("never forwards a detected body secret to the writer", async () => {
    const canary = generatedCanary(72);
    const writer = new IdempotentWriter();
    const host = new ConnectorHost(
      dependencies(
        connectorFromPages([
          page(1, `Useful text. authorization: bearer ${canary}`),
        ]),
        undefined,
        writer,
      ),
    );

    await expect(host.run()).resolves.toMatchObject({ pagesCommitted: 1 });
    expect(JSON.stringify(writer.envelopes)).not.toContain(canary);
  });

  it("keeps writer transport details out of ambiguous-commit errors", async () => {
    const canary = generatedCanary(81);
    const writer = new IdempotentWriter();
    writer.throwEveryTime = `credential ${canary}`;
    const diagnostics: ConnectorHostDiagnostic[] = [];
    const host = new ConnectorHost(
      dependencies(connectorFromPages([page(1)]), undefined, writer, {
        diagnosticSink: {
          record: (entry) => {
            diagnostics.push(entry);
          },
        },
      }),
    );

    let failure: unknown;
    try {
      await host.run();
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "commit-ambiguous" });
    expect(JSON.stringify(failure)).not.toContain(canary);
    expect(JSON.stringify(diagnostics)).not.toContain(canary);
  });

  it("rejects secret-bearing authentication metadata with a fixed error", async () => {
    const canary = generatedCanary(91);
    const diagnostics: ConnectorHostDiagnostic[] = [];
    const connector = sourceConnector(
      () => emptyPages(),
      async (): Promise<AuthState> => ({
        status: "ready",
        secretRefs: [],
        metadata: { refresh_token: canary },
      }),
    );
    const host = new ConnectorHost(
      dependencies(connector, undefined, undefined, {
        diagnosticSink: {
          record: (entry) => {
            diagnostics.push(entry);
          },
        },
      }),
    );
    const config: ConnectorConfig = {
      connectorInstanceId: CONNECTOR_ID,
      settings: {},
    };

    let failure: unknown;
    try {
      await host.authenticate({ config });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: "authentication-state-invalid",
      retryable: false,
    });
    expect(JSON.stringify(failure)).not.toContain(canary);
    expect(JSON.stringify(diagnostics)).not.toContain(canary);
  });

  it("rejects secret-bearing serializable connector settings before provider code runs", async () => {
    const canary = generatedCanary(99);
    const diagnostics: ConnectorHostDiagnostic[] = [];
    let authenticateCalls = 0;
    const connector = sourceConnector(
      () => emptyPages(),
      async (): Promise<AuthState> => {
        authenticateCalls += 1;
        return { status: "ready", secretRefs: [], metadata: {} };
      },
    );
    const host = new ConnectorHost(
      dependencies(connector, undefined, undefined, {
        diagnosticSink: {
          record: (entry) => {
            diagnostics.push(entry);
          },
        },
      }),
    );
    const config: ConnectorConfig = {
      connectorInstanceId: CONNECTOR_ID,
      settings: { api_key: canary },
    };

    let failure: unknown;
    try {
      await host.authenticate({ config });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: "configuration-invalid",
      retryable: false,
    });
    expect(authenticateCalls).toBe(0);
    expect(JSON.stringify(failure)).not.toContain(canary);
    expect(JSON.stringify(diagnostics)).not.toContain(canary);
  });

  it("maps hostile connector configuration traversal to a fixed error", async () => {
    const canary = "private-config-getter-canary";
    let authenticateCalls = 0;
    const connector = sourceConnector(
      () => emptyPages(),
      async () => {
        authenticateCalls += 1;
        return { status: "ready", secretRefs: [], metadata: {} };
      },
    );
    const rawConfig = Object.defineProperty(
      { settings: {} },
      "connectorInstanceId",
      {
        enumerable: true,
        get(): never {
          throw new Error(canary);
        },
      },
    );
    const host = new ConnectorHost(dependencies(connector));

    let failure: unknown;
    try {
      await host.authenticate({ config: rawConfig as ConnectorConfig });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: "configuration-invalid",
      retryable: false,
    });
    expect(authenticateCalls).toBe(0);
    expect(JSON.stringify(failure)).not.toContain(canary);
  });

  it("rejects incompatible or getter-throwing manifests without leaking their errors", () => {
    const canary = generatedCanary(108);
    const connector = sourceConnector(() => emptyPages());
    const incompatible = {
      ...connector,
      manifest: {
        ...connector.manifest,
        sdkCompatibility: {
          minimum: "2.0.0",
          maximumExclusive: "3.0.0",
        },
      },
    };
    expect(() => new ConnectorHost(dependencies(incompatible))).toThrowError(
      expect.objectContaining({ code: "sdk-version-incompatible" }),
    );

    const throwing = {
      connectorType: "synthetic",
      instanceId: CONNECTOR_ID,
      get manifest(): never {
        throw new Error(`manifest ${canary}`);
      },
      authenticate: connector.authenticate,
      poll: connector.poll,
    } as SourceConnector;
    let failure: unknown;
    try {
      new ConnectorHost(dependencies(throwing));
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "manifest-invalid" });
    expect(JSON.stringify(failure)).not.toContain(canary);
  });
});

function cyclicCursorPosition(): Record<string, unknown> {
  const value: Record<string, unknown> = {};
  value["self"] = value;
  return value;
}

function deepCursorPosition(depth: number): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let current = root;
  for (let index = 0; index < depth; index += 1) {
    const nested: Record<string, unknown> = {};
    current["nested"] = nested;
    current = nested;
  }
  return root;
}

function emptyPages(): AsyncIterable<SourcePage> {
  return {
    [Symbol.asyncIterator]() {
      return {
        next: async () => ({ done: true, value: undefined }),
      };
    },
  };
}

function failingPages(canary: string): AsyncIterable<SourcePage> {
  return {
    [Symbol.asyncIterator]() {
      return {
        next: async () => {
          throw new Error(`authorization: bearer ${canary}`);
        },
      };
    },
  };
}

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
