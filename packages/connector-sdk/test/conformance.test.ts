import {
  SourceConnectorError,
  createConnectorInstance,
  type AuthState,
  type ConnectorAuthorContext,
  type ConnectorCancellationSignal,
  type ConnectorCursor,
  type ConnectorDefinition,
  type ConnectorJsonObject,
  type ConnectorManifest,
  type SourceConnector,
  type SourcePage,
} from "@memory-cortex/connector-sdk";
import {
  runConnectorConformance,
  type ConnectorConformanceFixture,
  type ConnectorConformanceSubject,
} from "@memory-cortex/connector-sdk/testing";
import { describe, expect, it } from "vitest";

const OBSERVED_AT = "2032-03-04T05:06:07.000Z";
const INSTANCE_ID = "conformance-instance";
const AUTHOR_CONTEXT: ConnectorAuthorContext = {
  clock: {
    now: () => new Date(OBSERVED_AT),
    sleep: async () => undefined,
  },
  credentials: {
    withSecret: async (_name, operation) =>
      operation(new Uint8Array([1, 2, 3])),
  },
  hasher: {
    create: () => ({
      update: () => undefined,
      digest: async () => "conformance-digest",
    }),
    digestJson: async () => "conformance-digest",
  },
};

describe("connector conformance runner", () => {
  it("verifies deterministic lifecycle, rejection, and source-error scenarios", async () => {
    const report = await runConnectorConformance(fullFixture());

    expect(report).toEqual({
      protocolVersion: 1,
      status: "passed",
      checks: [
        { id: "manifest", status: "passed" },
        { id: "authentication", status: "passed" },
        { id: "initial-sync", status: "passed" },
        { id: "checkpoint-replay", status: "passed" },
        { id: "incremental-sync", status: "passed" },
        { id: "deletes", status: "passed" },
        { id: "cancellation", status: "passed" },
        { id: "malformed-page-rejected", status: "passed" },
        { id: "oversized-page-rejected", status: "passed" },
        { id: "source-authentication-failure", status: "passed" },
        { id: "source-throttling", status: "passed" },
        { id: "source-reauthorization", status: "passed" },
        { id: "cursor-recovery", status: "passed" },
      ],
    });
    expect(Object.isFrozen(report)).toBe(true);
    expect(Object.isFrozen(report.checks)).toBe(true);
    const serialized = JSON.stringify(report);
    for (const content of [
      "alpha-body",
      "alpha-body-incremental",
      "beta-body",
      "conformance-instance",
      "synthetic-mail",
    ]) {
      expect(serialized).not.toContain(content);
    }
  });

  it("returns fixed content-free failure codes without provider error text", async () => {
    const fixture = fullFixture();
    const report = await runConnectorConformance({
      ...fixture,
      source: {
        ...fixture.source,
        authenticationFailed: {
          operation: "authenticate",
          retryable: false,
          create: () =>
            connectorWith({
              authenticate: async () => {
                throw new Error("provider-secret-canary");
              },
            }),
        },
      },
    });

    expect(report.status).toBe("failed");
    expect(
      report.checks.find(({ id }) => id === "source-authentication-failure"),
    ).toEqual({
      id: "source-authentication-failure",
      status: "failed",
      code: "expectation-failed",
    });
    expect(JSON.stringify(report)).not.toContain("provider-secret-canary");
  });

  it("skips optional deletes and provider scenarios without weakening core checks", async () => {
    const report = await runConnectorConformance({
      createSubject: () => createSubject(false),
    });

    expect(report.status).toBe("passed");
    expect(report.checks.find(({ id }) => id === "deletes")).toEqual({
      id: "deletes",
      status: "skipped",
    });
    for (const id of [
      "source-authentication-failure",
      "source-throttling",
      "source-reauthorization",
      "cursor-recovery",
    ]) {
      expect(report.checks.find((check) => check.id === id)?.status).toBe(
        "skipped",
      );
    }
    expect(
      report.checks
        .filter(({ status }) => status !== "skipped")
        .every(({ status }) => status === "passed"),
    ).toBe(true);
  });

  it("fails the required deletes check when a later subject cannot be created", async () => {
    let incrementalCheckAdvanced = false;
    const fixture = fullFixture();
    const report = await runConnectorConformance({
      ...fixture,
      createSubject: () => {
        if (incrementalCheckAdvanced) {
          throw new Error("fixture-secret-canary");
        }
        const subject = createSubject(true);
        return {
          ...subject,
          advanceIncremental: async () => {
            await subject.advanceIncremental();
            incrementalCheckAdvanced = true;
          },
        };
      },
    });

    expect(report.status).toBe("failed");
    expect(report.checks.find(({ id }) => id === "deletes")).toEqual({
      id: "deletes",
      status: "failed",
      code: "unexpected-error",
    });
    expect(JSON.stringify(report)).not.toContain("fixture-secret-canary");
  });

  it("accepts cursor-only checkpoint pages without requiring quiescence", async () => {
    const report = await runConnectorConformance({
      createSubject: () => heartbeatSubject(),
    });

    expect(report.status).toBe("passed");
    expect(
      report.checks.find(({ id }) => id === "incremental-sync")?.status,
    ).toBe("passed");
  });

  it("rejects a no-op advance that only exposes preloaded state", async () => {
    const report = await runConnectorConformance({
      createSubject: () => preloadedNoOpSubject(),
    });

    expect(report.status).toBe("failed");
    expect(report.checks.find(({ id }) => id === "incremental-sync")).toEqual({
      id: "incremental-sync",
      status: "failed",
      code: "expectation-failed",
    });
  });

  it("rejects constructor-cached page identity that changes after restart", async () => {
    let installations = 0;
    const report = await runConnectorConformance({
      createSubject: () => {
        installations += 1;
        const cachedPageId = `volatile-page-${installations}`;
        return {
          connector: connectorWith({
            manifest: manifest(false),
            poll: (cursor) =>
              cursor === null
                ? pages([page(0, cachedPageId, initialPage().events)])
                : pages([]),
          }),
          crashAfterApplyAtSequence: 0,
          advanceIncremental() {},
        };
      },
    });

    expect(report.status).toBe("failed");
    expect(report.checks.find(({ id }) => id === "checkpoint-replay")).toEqual({
      id: "checkpoint-replay",
      status: "failed",
      code: "expectation-failed",
    });
  });

  it("rejects a fresh facade over a reused connector runtime", async () => {
    const reused = createSubject(false);
    const definition = connectorDefinition(() => reused.connector);
    const report = await runConnectorConformance({
      createSubject: () => ({
        ...reused,
        connector: createConnectorInstance(definition, {
          instanceId: INSTANCE_ID,
          settings: {},
          context: AUTHOR_CONTEXT,
        }),
      }),
    });

    expect(report.status).toBe("failed");
    expect(report.checks.find(({ id }) => id === "checkpoint-replay")).toEqual({
      id: "checkpoint-replay",
      status: "failed",
      code: "expectation-failed",
    });
  });

  it("accepts genuinely fresh equivalent helper-created runtimes", async () => {
    const report = await runConnectorConformance({
      createSubject: () => helperCreatedSubject(),
    });

    expect(report.status).toBe("passed");
    expect(report.checks.find(({ id }) => id === "checkpoint-replay")).toEqual({
      id: "checkpoint-replay",
      status: "passed",
    });
  });
});

function helperCreatedSubject(): ConnectorConformanceSubject {
  const subject = createSubject(false);
  return {
    ...subject,
    connector: createConnectorInstance(
      connectorDefinition(() => subject.connector),
      {
        instanceId: INSTANCE_ID,
        settings: {},
        context: AUTHOR_CONTEXT,
      },
    ),
  };
}

function connectorDefinition(
  create: () => SourceConnector,
): ConnectorDefinition<ConnectorJsonObject> {
  return {
    manifest: manifest(false),
    parseSettings: (settings) => settings,
    create,
  };
}

function heartbeatSubject(): ConnectorConformanceSubject {
  let incrementalVisible = false;
  return {
    connector: connectorWith({
      manifest: manifest(false),
      poll: (cursor, context) => {
        if (cursor === null)
          return cancellationAwarePages([initialPage()], context.cancellation);
        if (incrementalVisible) {
          return cancellationAwarePages(
            [
              page(cursor.sequence + 1, "heartbeat-incremental", [
                {
                  type: "upsert",
                  revision: "alpha-r2",
                  document: {
                    external_id: "alpha",
                    source: "synthetic-mail",
                    timestamp: OBSERVED_AT,
                    body: "alpha-body-incremental",
                    metadata: {},
                  },
                },
              ]),
            ],
            context.cancellation,
          );
        }
        return cancellationAwarePages(
          [page(cursor.sequence + 1, `heartbeat-${cursor.sequence + 1}`, [])],
          context.cancellation,
        );
      },
    }),
    crashAfterApplyAtSequence: 0,
    advanceIncremental() {
      incrementalVisible = true;
    },
  };
}

function preloadedNoOpSubject(): ConnectorConformanceSubject {
  return {
    connector: connectorWith({
      manifest: manifest(false),
      poll: (cursor) =>
        cursor === null ? pages([initialPage()]) : pages([incrementalPage()]),
    }),
    crashAfterApplyAtSequence: 0,
    advanceIncremental() {},
  };
}

function fullFixture(): ConnectorConformanceFixture {
  return {
    createSubject: () => createSubject(true),
    source: {
      authenticationFailed: {
        operation: "authenticate",
        retryable: false,
        create: () =>
          connectorWith({
            authenticate: async () => {
              throw new SourceConnectorError("authentication-failed", false);
            },
          }),
      },
      throttled: {
        operation: "poll",
        retryable: true,
        retryAfterMs: 250,
        create: () =>
          connectorWith({
            poll: () =>
              rejectedPages(new SourceConnectorError("throttled", true, 250)),
          }),
      },
      reauthorization: () =>
        connectorWith({
          authenticate: async () => ({
            status: "reauth-required",
            secretRefs: [],
            metadata: {},
          }),
        }),
      cursorRecovery: {
        code: "cursor-expired",
        cursor: {
          connectorId: INSTANCE_ID,
          position: { token: "expired" },
          sequence: 99,
        },
        create: () =>
          connectorWith({
            poll: (cursor) => {
              if (cursor === null) return pages([initialPage()]);
              return cursor.sequence === 99
                ? rejectedPages(
                    new SourceConnectorError("cursor-expired", false),
                  )
                : pages([]);
            },
          }),
      },
    },
  };
}

function createSubject(deletes: boolean): ConnectorConformanceSubject {
  let phase = 0;
  const connector = connectorWith({
    manifest: manifest(deletes),
    poll: (cursor, context) =>
      lifecyclePages(cursor, phase, context.cancellation),
  });
  return {
    connector,
    crashAfterApplyAtSequence: 0,
    advanceIncremental() {
      phase = Math.max(phase, 1);
    },
    ...(deletes
      ? {
          advanceDelete() {
            phase = 2;
            return "beta";
          },
        }
      : {}),
  };
}

function connectorWith(
  overrides: Partial<
    Pick<SourceConnector, "authenticate" | "manifest" | "poll">
  >,
): SourceConnector {
  const selectedManifest = overrides.manifest ?? manifest(true);
  return Object.freeze({
    connectorType: selectedManifest.connectorType,
    instanceId: INSTANCE_ID,
    manifest: selectedManifest,
    authenticate:
      overrides.authenticate ??
      (async (): Promise<AuthState> => ({
        status: "ready",
        secretRefs: [],
        metadata: {},
      })),
    poll: overrides.poll ?? (() => pages([initialPage()])),
  });
}

function manifest(deletes: boolean): ConnectorManifest {
  const capabilities: ConnectorManifest["capabilities"] = deletes
    ? ["initial-sync", "incremental-sync", "deletes"]
    : ["initial-sync", "incremental-sync"];
  const value: ConnectorManifest = {
    manifestVersion: 1,
    connectorType: "synthetic-conformance",
    sdkCompatibility: { minimum: "1.0.0", maximumExclusive: "2.0.0" },
    displayName: "Synthetic conformance connector",
    capabilities,
    authType: "none",
    sourceKinds: ["synthetic-mail"],
    configuration: { schemaVersion: 1, jsonSchema: { type: "object" } },
  };
  return Object.freeze(value);
}

async function* lifecyclePages(
  cursor: ConnectorCursor | null,
  phase: number,
  cancellation: ConnectorCancellationSignal,
): AsyncIterable<SourcePage> {
  if (cancellation.cancelled) {
    throw new SourceConnectorError("cancelled", false);
  }
  const sequence = cursor?.sequence ?? -1;
  if (sequence < 0) yield initialPage();
  if (phase >= 1 && sequence < 1) yield incrementalPage();
  if (phase >= 2 && sequence < 2) yield deletionPage();
}

function initialPage(): SourcePage {
  return page(0, "initial-page", [
    {
      type: "upsert",
      revision: "alpha-r1",
      document: {
        external_id: "alpha",
        source: "synthetic-mail",
        timestamp: OBSERVED_AT,
        subject: "Alpha",
        body: "alpha-body",
        metadata: {},
      },
    },
  ]);
}

function incrementalPage(): SourcePage {
  return page(1, "incremental-page", [
    {
      type: "upsert",
      revision: "alpha-r2",
      document: {
        external_id: "alpha",
        source: "synthetic-mail",
        timestamp: OBSERVED_AT,
        subject: "Alpha revised",
        body: "alpha-body-incremental",
        metadata: {},
      },
    },
    {
      type: "upsert",
      revision: "beta-r1",
      document: {
        external_id: "beta",
        source: "synthetic-mail",
        timestamp: OBSERVED_AT,
        subject: "Beta",
        body: "beta-body",
        metadata: {},
      },
    },
  ]);
}

function deletionPage(): SourcePage {
  return page(2, "deletion-page", [
    { type: "delete", external_id: "beta", revision: "beta-r2-delete" },
  ]);
}

function page(
  sequence: number,
  pageId: string,
  events: SourcePage["events"],
): SourcePage {
  return {
    events,
    checkpoint: {
      connectorId: INSTANCE_ID,
      cursor: {
        connectorId: INSTANCE_ID,
        position: { sequence },
        sequence,
      },
      pageId,
      eventCount: events.length,
      observedAt: OBSERVED_AT,
    },
  };
}

async function* pages(
  values: readonly SourcePage[],
): AsyncIterable<SourcePage> {
  for (const value of values) yield value;
}

async function* cancellationAwarePages(
  values: readonly SourcePage[],
  cancellation: ConnectorCancellationSignal,
): AsyncIterable<SourcePage> {
  if (cancellation.cancelled) {
    throw new SourceConnectorError("cancelled", false);
  }
  for (const value of values) yield value;
}

function rejectedPages(error: unknown): AsyncIterable<SourcePage> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<SourcePage> {
      return {
        next: () => Promise.reject(error),
      };
    },
  };
}
