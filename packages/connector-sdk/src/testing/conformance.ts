import {
  parseSourceConnectorFailure,
  type ConnectorCancellationSignal,
  type ConnectorCursor,
  type SourceConnector,
  type SourceDoc,
  type SourcePage,
} from "../contract.js";

import { MockConnectorHost, MockConnectorHostError } from "./mock-host.js";

const FIXED_OBSERVED_AT = "2000-01-01T00:00:00.000Z";
const NEVER_CANCELLED: ConnectorCancellationSignal = Object.freeze({
  cancelled: false,
  wait: () => new Promise<void>(() => undefined),
});
const ALREADY_CANCELLED: ConnectorCancellationSignal = Object.freeze({
  cancelled: true,
  wait: () => Promise.resolve(),
});

export type ConnectorConformanceCheckId =
  | "manifest"
  | "authentication"
  | "initial-sync"
  | "checkpoint-replay"
  | "incremental-sync"
  | "deletes"
  | "cancellation"
  | "malformed-page-rejected"
  | "oversized-page-rejected"
  | "source-authentication-failure"
  | "source-throttling"
  | "source-reauthorization"
  | "cursor-recovery";

export type ConnectorConformanceCheckStatus = "failed" | "passed" | "skipped";

export type ConnectorConformanceFailureCode =
  "expectation-failed" | "fixture-invalid" | "unexpected-error";

export interface ConnectorConformanceCheck {
  readonly id: ConnectorConformanceCheckId;
  readonly status: ConnectorConformanceCheckStatus;
  /** Fixed code only. Source data and provider error text are never retained. */
  readonly code?: ConnectorConformanceFailureCode | undefined;
}

export interface ConnectorConformanceReport {
  readonly protocolVersion: 1;
  readonly status: "failed" | "passed";
  readonly checks: readonly ConnectorConformanceCheck[];
}

/**
 * One isolated, deterministic connector instance seeded with at least one
 * initial document. Replaying a cursor must return the same page ID and
 * canonically equivalent ordered events. Incremental advancement must change
 * materialized document state. One complete `poll` iteration must expose the
 * fixture's bounded current backlog; cursor-only checkpoint pages are valid.
 */
export interface ConnectorConformanceSubject {
  readonly connector: SourceConnector;
  /** Sequence of a page that is safe to replay after apply-before-checkpoint. */
  readonly crashAfterApplyAtSequence: number;
  /** Make one deterministic incremental change visible to the connector. */
  advanceIncremental(): void | Promise<void>;
  /** Required when the connector manifest declares the `deletes` capability. */
  /** Make an authoritative delete visible and return its external document ID. */
  advanceDelete?(): string | Promise<string>;
}

export type ConnectorConformanceSubjectFactory = () =>
  ConnectorConformanceSubject | Promise<ConnectorConformanceSubject>;

export type ConnectorConformanceConnectorFactory = () =>
  SourceConnector | Promise<SourceConnector>;

export interface ConnectorConformanceFailureScenario {
  readonly create: ConnectorConformanceConnectorFactory;
  readonly operation: "authenticate" | "poll";
  readonly retryable: boolean;
  readonly retryAfterMs?: number | undefined;
}

export interface ConnectorConformanceCursorRecoveryScenario {
  readonly create: ConnectorConformanceConnectorFactory;
  /** A provider cursor known to require full-sync recovery. */
  readonly cursor: ConnectorCursor;
  readonly code: "cursor-expired" | "cursor-invalid";
}

export interface ConnectorConformanceSourceScenarios {
  readonly authenticationFailed?:
    ConnectorConformanceFailureScenario | undefined;
  readonly throttled?: ConnectorConformanceFailureScenario | undefined;
  /** Connector whose authenticate call returns `reauth-required`. */
  readonly reauthorization?: ConnectorConformanceConnectorFactory | undefined;
  readonly cursorRecovery?:
    ConnectorConformanceCursorRecoveryScenario | undefined;
}

/**
 * Framework-neutral fixture. `createSubject` is called repeatedly and must
 * return fresh isolated state each time. Optional source scenarios should use
 * the connector's real provider-error translation path whenever practical.
 */
export interface ConnectorConformanceFixture {
  readonly createSubject: ConnectorConformanceSubjectFactory;
  readonly source?: ConnectorConformanceSourceScenarios | undefined;
}

/**
 * Runs the public connector contract against the in-memory mock host. The
 * returned report is deterministic and content-free, making it safe for CI
 * logs and author-side compatibility checks. Passing is not package or
 * security certification.
 */
export async function runConnectorConformance(
  fixture: ConnectorConformanceFixture,
): Promise<ConnectorConformanceReport> {
  const checks: ConnectorConformanceCheck[] = [];
  let baselineDeclaresDeletes = false;
  const run = async (
    id: ConnectorConformanceCheckId,
    supported: boolean,
    operation: () => Promise<void>,
  ): Promise<void> => {
    if (!supported) {
      checks.push(frozenCheck(id, "skipped"));
      return;
    }
    try {
      await operation();
      checks.push(frozenCheck(id, "passed"));
    } catch (error) {
      checks.push(frozenCheck(id, "failed", conformanceFailureCode(error)));
    }
  };

  await run("manifest", true, async () => {
    const subject = await subjectFrom(fixture);
    const capabilities = new Set(subject.connector.manifest.capabilities);
    expect(capabilities.has("initial-sync"));
    expect(capabilities.has("incremental-sync"));
    if (capabilities.has("deletes")) {
      expect(typeof subject.advanceDelete === "function");
    }
    new MockConnectorHost(subject.connector);
    baselineDeclaresDeletes = capabilities.has("deletes");
  });

  await run("authentication", true, async () => {
    const host = new MockConnectorHost((await subjectFrom(fixture)).connector);
    const state = await host.authenticate();
    expect(state.status === "ready");
  });

  await run("initial-sync", true, async () => {
    const host = new MockConnectorHost((await subjectFrom(fixture)).connector);
    const result = await host.run();
    expect(result.pagesApplied > 0);
    expect(result.eventsObserved > 0);
    expect(result.checkpoint !== null);
    expect(host.documents().length > 0);
  });

  await run("checkpoint-replay", true, async () => {
    const crashedSubject = await subjectFrom(fixture);
    const crashedHost = new MockConnectorHost(crashedSubject.connector);
    await expectHostError(
      crashedHost.run({
        crashAfterApplyAtSequence: crashedSubject.crashAfterApplyAtSequence,
      }),
      "injected-crash",
    );
    expect(crashedHost.documents().length > 0);
    const restartedSubject = await subjectFrom(fixture);
    const restartedHost = crashedHost.restart(restartedSubject.connector);
    const replayed = await restartedHost.run();
    expect(replayed.checkpoint !== null);

    const cleanHost = new MockConnectorHost(
      (await subjectFrom(fixture)).connector,
    );
    await cleanHost.run();
    expect(
      canonicalDocuments(restartedHost.documents()) ===
        canonicalDocuments(cleanHost.documents()),
    );
  });

  await run("incremental-sync", true, async () => {
    const subject = await subjectFrom(fixture);
    const control = await subjectFrom(fixture);
    const host = new MockConnectorHost(subject.connector);
    const controlHost = new MockConnectorHost(control.connector);
    const initial = await host.run();
    const controlInitial = await controlHost.run();
    expect(initial.checkpoint !== null);
    expect(controlInitial.checkpoint !== null);
    const before = canonicalDocuments(host.documents());
    expect(canonicalDocuments(controlHost.documents()) === before);
    await subject.advanceIncremental();
    const incremental = await host.run();
    await controlHost.run();
    expect(incremental.pagesApplied > 0);
    expect(incremental.eventsObserved > 0);
    expect(incremental.checkpoint !== null);
    expect(
      incremental.checkpoint.cursor.sequence >
        initial.checkpoint.cursor.sequence,
    );
    expect(
      canonicalDocuments(host.documents()) !==
        canonicalDocuments(controlHost.documents()),
    );
  });

  await run("deletes", baselineDeclaresDeletes, async () => {
    const subject = await subjectFrom(fixture);
    expect(typeof subject.advanceDelete === "function");
    const host = new MockConnectorHost(subject.connector);
    await host.run();
    await subject.advanceIncremental();
    await host.run();
    const before = host.documents().length;
    expect(before > 0);
    const deletedExternalId = await subject.advanceDelete?.();
    expect(
      typeof deletedExternalId === "string" && deletedExternalId.length > 0,
    );
    expect(
      host
        .documents()
        .some(({ external_id }) => external_id === deletedExternalId),
    );
    const deletion = await host.run();
    expect(deletion.pagesApplied > 0);
    expect(deletion.eventsObserved > 0);
    expect(host.documents().length < before);
    expect(
      !host
        .documents()
        .some(({ external_id }) => external_id === deletedExternalId),
    );
  });

  await run("cancellation", true, async () => {
    const subject = await subjectFrom(fixture);
    const host = new MockConnectorHost(subject.connector);
    await expectHostError(host.authenticate(ALREADY_CANCELLED), "cancelled");
    await expectHostError(
      host.run({ cancellation: ALREADY_CANCELLED }),
      "cancelled",
    );
    const cancellation = mutableCancellation();
    const poll = subject.connector.poll(null, {
      cancellation: cancellation.signal,
    });
    const iterator = poll[Symbol.asyncIterator]();
    cancellation.cancel();
    try {
      const result = await iterator.next();
      expect(result.done === true);
    } catch (error) {
      expect(parseSourceConnectorFailure(error)?.code === "cancelled");
    } finally {
      await iterator.return?.();
    }
  });

  await run("malformed-page-rejected", true, async () => {
    const subject = await subjectFrom(fixture);
    const connector = connectorWithPages(subject.connector, [
      malformedPage(subject.connector.instanceId),
    ]);
    await expectHostError(
      new MockConnectorHost(connector).run(),
      "page-invalid",
    );
  });

  await run("oversized-page-rejected", true, async () => {
    const subject = await subjectFrom(fixture);
    const connector = connectorWithPages(subject.connector, [
      oversizedPage(subject.connector.instanceId),
    ]);
    await expectHostError(
      new MockConnectorHost(connector, {
        maxPageCharacters: 1_024,
      }).run(),
      "page-too-large",
    );
  });

  await run(
    "source-authentication-failure",
    fixture.source?.authenticationFailed !== undefined,
    async () => {
      const scenario = fixture.source?.authenticationFailed;
      expect(scenario !== undefined);
      await verifySourceFailure(
        scenario as ConnectorConformanceFailureScenario,
        "authentication-failed",
      );
    },
  );

  await run(
    "source-throttling",
    fixture.source?.throttled !== undefined,
    async () => {
      const scenario = fixture.source?.throttled;
      expect(scenario !== undefined);
      await verifySourceFailure(
        scenario as ConnectorConformanceFailureScenario,
        "throttled",
      );
    },
  );

  await run(
    "source-reauthorization",
    fixture.source?.reauthorization !== undefined,
    async () => {
      const factory = fixture.source?.reauthorization;
      expect(factory !== undefined);
      const connector = await (
        factory as ConnectorConformanceConnectorFactory
      )();
      const state = await new MockConnectorHost(connector).authenticate();
      expect(state.status === "reauth-required");
    },
  );

  await run(
    "cursor-recovery",
    fixture.source?.cursorRecovery !== undefined,
    async () => {
      const scenario = fixture.source?.cursorRecovery;
      expect(scenario !== undefined);
      await verifyCursorRecovery(
        scenario as ConnectorConformanceCursorRecoveryScenario,
      );
    },
  );

  return deepFreeze({
    protocolVersion: 1 as const,
    status: checks.some(({ status }) => status === "failed")
      ? ("failed" as const)
      : ("passed" as const),
    checks: Object.freeze([...checks]),
  });
}

function mutableCancellation(): {
  readonly signal: ConnectorCancellationSignal;
  cancel(): void;
} {
  let cancelled = false;
  let resolveWait: (() => void) | undefined;
  const waited = new Promise<void>((resolve) => {
    resolveWait = resolve;
  });
  return {
    signal: {
      get cancelled() {
        return cancelled;
      },
      wait: () => waited,
    },
    cancel() {
      cancelled = true;
      resolveWait?.();
    },
  };
}

async function subjectFrom(
  fixture: ConnectorConformanceFixture,
): Promise<ConnectorConformanceSubject> {
  if (
    typeof fixture !== "object" ||
    fixture === null ||
    typeof fixture.createSubject !== "function"
  ) {
    throw new ConnectorConformanceFixtureError();
  }
  let subject: ConnectorConformanceSubject;
  try {
    subject = await fixture.createSubject();
  } catch {
    throw new ConnectorConformanceUnexpectedError();
  }
  if (
    typeof subject !== "object" ||
    subject === null ||
    typeof subject.connector !== "object" ||
    subject.connector === null ||
    !Number.isSafeInteger(subject.crashAfterApplyAtSequence) ||
    subject.crashAfterApplyAtSequence < 0 ||
    typeof subject.advanceIncremental !== "function" ||
    (subject.advanceDelete !== undefined &&
      typeof subject.advanceDelete !== "function")
  ) {
    throw new ConnectorConformanceFixtureError();
  }
  return subject;
}

async function verifySourceFailure(
  scenario: ConnectorConformanceFailureScenario,
  code: "authentication-failed" | "throttled",
): Promise<void> {
  expect(typeof scenario.create === "function");
  expect(
    scenario.operation === "authenticate" || scenario.operation === "poll",
  );
  expect(typeof scenario.retryable === "boolean");
  if (scenario.retryAfterMs !== undefined) {
    expect(
      Number.isSafeInteger(scenario.retryAfterMs) && scenario.retryAfterMs >= 0,
    );
  }
  const connector = await scenario.create();
  const error = await captureSourceFailure(connector, scenario.operation, null);
  const parsed = parseSourceConnectorFailure(error);
  expect(parsed !== null);
  expect(parsed?.code === code);
  expect(parsed?.retryable === scenario.retryable);
  expect(parsed?.retryAfterMs === scenario.retryAfterMs);
}

async function verifyCursorRecovery(
  scenario: ConnectorConformanceCursorRecoveryScenario,
): Promise<void> {
  expect(typeof scenario.create === "function");
  expect(
    scenario.code === "cursor-expired" || scenario.code === "cursor-invalid",
  );
  const connector = await scenario.create();
  expect(scenario.cursor.connectorId === connector.instanceId);
  const error = await captureSourceFailure(connector, "poll", scenario.cursor);
  const parsed = parseSourceConnectorFailure(error);
  expect(parsed?.code === scenario.code);
  const host = new MockConnectorHost(connector);
  const recovered = await host.run();
  expect(recovered.pagesApplied > 0);
  expect(recovered.checkpoint !== null);
}

async function captureSourceFailure(
  connector: SourceConnector,
  operation: "authenticate" | "poll",
  cursor: ConnectorCursor | null,
): Promise<unknown> {
  try {
    if (operation === "authenticate") {
      await connector.authenticate({ cancellation: NEVER_CANCELLED });
    } else {
      const iterable = connector.poll(cursor, {
        cancellation: NEVER_CANCELLED,
      });
      const iterator = iterable[Symbol.asyncIterator]();
      try {
        await iterator.next();
      } finally {
        await iterator.return?.();
      }
    }
  } catch (error) {
    return error;
  }
  throw new ConnectorConformanceExpectationError();
}

function connectorWithPages(
  connector: SourceConnector,
  pages: readonly SourcePage[],
): SourceConnector {
  return Object.freeze({
    connectorType: connector.connectorType,
    instanceId: connector.instanceId,
    manifest: connector.manifest,
    authenticate: connector.authenticate.bind(connector),
    async *poll(): AsyncIterable<SourcePage> {
      for (const page of pages) yield page;
    },
  });
}

function malformedPage(connectorId: string): SourcePage {
  return {
    events: [],
    checkpoint: {
      connectorId,
      cursor: { connectorId, position: null, sequence: 0 },
      pageId: "conformance-malformed",
      eventCount: 1,
      observedAt: FIXED_OBSERVED_AT,
    },
  } as SourcePage;
}

function oversizedPage(connectorId: string): SourcePage {
  return {
    events: [
      {
        type: "upsert",
        revision: "conformance-oversized-revision",
        document: {
          external_id: "conformance-oversized-document",
          source: "conformance",
          timestamp: FIXED_OBSERVED_AT,
          body: "x".repeat(4_096),
          metadata: {},
        },
      },
    ],
    checkpoint: {
      connectorId,
      cursor: { connectorId, position: null, sequence: 0 },
      pageId: "conformance-oversized",
      eventCount: 1,
      observedAt: FIXED_OBSERVED_AT,
    },
  };
}

async function expectHostError(
  operation: Promise<unknown>,
  code: MockConnectorHostError["code"],
): Promise<void> {
  try {
    await operation;
  } catch (error) {
    expect(error instanceof MockConnectorHostError);
    expect(error instanceof MockConnectorHostError && error.code === code);
    return;
  }
  throw new ConnectorConformanceExpectationError();
}

function canonicalDocuments(documents: readonly SourceDoc[]): string {
  return canonical(documents);
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Readonly<Record<string, unknown>>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(",")}}`;
}

function expect(condition: boolean): asserts condition {
  if (!condition) throw new ConnectorConformanceExpectationError();
}

function frozenCheck(
  id: ConnectorConformanceCheckId,
  status: ConnectorConformanceCheckStatus,
  code?: ConnectorConformanceFailureCode,
): ConnectorConformanceCheck {
  return Object.freeze({ id, status, ...(code === undefined ? {} : { code }) });
}

function conformanceFailureCode(
  error: unknown,
): ConnectorConformanceFailureCode {
  if (
    error instanceof ConnectorConformanceExpectationError ||
    error instanceof MockConnectorHostError
  )
    return "expectation-failed";
  if (error instanceof ConnectorConformanceFixtureError)
    return "fixture-invalid";
  return "unexpected-error";
}

class ConnectorConformanceExpectationError extends Error {
  constructor() {
    super("Connector conformance expectation failed");
    this.name = "ConnectorConformanceExpectationError";
  }
}

class ConnectorConformanceFixtureError extends Error {
  constructor() {
    super("Connector conformance fixture is invalid");
    this.name = "ConnectorConformanceFixtureError";
  }
}

class ConnectorConformanceUnexpectedError extends Error {
  constructor() {
    super("Connector conformance operation failed");
    this.name = "ConnectorConformanceUnexpectedError";
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
