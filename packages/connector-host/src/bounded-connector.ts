import {
  parseSourceConnectorFailure,
  type ConnectorAuthenticationContext,
  type ConnectorPollContext,
  type SourceConnectorFailure,
} from "@memory-cortex/connector-sdk";
import {
  type Clock,
  ConnectorCursorSchema,
  SourcePageSchema,
  type AuthState,
  type ConnectorCursor,
  type ConnectorManifest,
  type SourceConnector,
  type SourcePage,
} from "@memory-cortex/contracts";

import { awaitBoundary } from "./control.js";
import {
  ConnectorHostError,
  hostError,
  hostErrorFromSourceFailure,
  type ConnectorHostErrorCode,
} from "./errors.js";
import type {
  ConnectorCancellationSignal,
  ConnectorHostLimits,
  ConnectorRunBudget,
} from "./types.js";

interface BoundedConnectorDependencies {
  readonly connector: SourceConnector;
  readonly manifest: ConnectorManifest;
  readonly clock: Clock;
  readonly cancellation: ConnectorCancellationSignal;
  readonly cancelOperation: () => void;
  readonly deadlineMs: number;
  readonly limits: ConnectorHostLimits;
  readonly runBudget: ConnectorRunBudget;
}

export class BoundedSourceConnector implements SourceConnector {
  readonly connectorType: string;
  readonly instanceId: string;
  readonly manifest: ConnectorManifest;
  #failure: ConnectorHostError | null = null;
  readonly #dependencies: BoundedConnectorDependencies;

  constructor(dependencies: BoundedConnectorDependencies) {
    this.#dependencies = dependencies;
    this.connectorType = dependencies.connector.connectorType;
    this.instanceId = dependencies.connector.instanceId;
    this.manifest = dependencies.manifest;
  }

  authenticate(context: ConnectorAuthenticationContext): Promise<AuthState> {
    return this.#dependencies.connector.authenticate(context);
  }

  poll(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext,
  ): AsyncIterable<SourcePage> {
    // The production wrapper always uses its host-owned cancellation signal.
    void context;
    return this.#boundedPages(cursor);
  }

  consumeFailure(): ConnectorHostError | null {
    const failure = this.#failure;
    this.#failure = null;
    return failure;
  }

  async *#boundedPages(
    cursor: ConnectorCursor | null,
  ): AsyncIterable<SourcePage> {
    this.#assertActive();
    if (
      this.#dependencies.runBudget.pagesObserved >=
      this.#dependencies.limits.maxPagesPerRun
    ) {
      this.#fail("page-budget-exceeded");
    }
    let parsedCursor: ConnectorCursor | null = null;
    if (cursor !== null) {
      const snapshot = snapshotJson(cursor, this.#dependencies.limits);
      if (snapshot.status !== "accepted") {
        this.#fail(
          snapshot.status === "invalid" ? "page-invalid" : "page-too-large",
        );
      }
      let result: ReturnType<typeof ConnectorCursorSchema.safeParse>;
      try {
        result = ConnectorCursorSchema.safeParse(snapshot.value);
      } catch {
        this.#fail("page-invalid");
      }
      if (!result.success || result.data.connectorId !== this.instanceId) {
        this.#fail("page-invalid");
      }
      parsedCursor = deepFreeze(result.data);
    }

    let previousSequence = parsedCursor?.sequence ?? -1;

    let iterator: AsyncIterator<SourcePage>;
    try {
      const iterable = this.#dependencies.connector.poll(parsedCursor, {
        cancellation: this.#dependencies.cancellation,
      });
      iterator = iterable[Symbol.asyncIterator]();
    } catch {
      this.#fail("provider-unavailable");
    }

    let pages = 0;
    const pageIds = new Set<string>();

    try {
      while (pages < this.#dependencies.limits.maxPagesPerRun) {
        this.#assertActive();
        let next: IteratorResult<SourcePage>;
        try {
          next = await awaitBoundary(() => Promise.resolve(iterator.next()), {
            clock: this.#dependencies.clock,
            cancellation: this.#dependencies.cancellation,
            deadlineMs: this.#dependencies.deadlineMs,
            operationTimeoutMs: this.#dependencies.limits.pageTimeoutMs,
            timeoutCode: "page-timeout",
            rejectionCode: "provider-unavailable",
            cancelOperation: this.#dependencies.cancelOperation,
          });
        } catch (error) {
          if (error instanceof ConnectorHostError) this.#fail(error.code);
          const connectorFailure = parseSourceConnectorFailure(error);
          if (connectorFailure !== null) this.#failConnector(connectorFailure);
          this.#fail("provider-unavailable");
        }
        if (next.done === true) return;

        const snapshot = snapshotJson(next.value, this.#dependencies.limits);
        if (snapshot.status !== "accepted") {
          this.#fail(
            snapshot.status === "invalid" ? "page-invalid" : "page-too-large",
          );
        }
        const rawEventCount = rawEventsLength(snapshot.value);
        if (
          rawEventCount === null ||
          rawEventCount > this.#dependencies.limits.maxEventsPerPage
        ) {
          this.#fail(
            rawEventCount === null ? "page-invalid" : "event-budget-exceeded",
          );
        }
        let parsed: ReturnType<typeof SourcePageSchema.safeParse>;
        try {
          parsed = SourcePageSchema.safeParse(snapshot.value);
        } catch {
          this.#fail("page-invalid");
        }
        if (!parsed.success) this.#fail("page-invalid");
        const page = deepFreeze(parsed.data);
        if (
          page.checkpoint.connectorId !== this.instanceId ||
          page.checkpoint.cursor.connectorId !== this.instanceId ||
          page.checkpoint.cursor.sequence <= previousSequence ||
          pageIds.has(page.checkpoint.pageId)
        ) {
          this.#fail("page-invalid");
        }
        this.#dependencies.runBudget.eventsObserved += page.events.length;
        if (
          this.#dependencies.runBudget.eventsObserved >
          this.#dependencies.limits.maxEventsPerRun
        ) {
          this.#fail("event-budget-exceeded");
        }
        pageIds.add(page.checkpoint.pageId);
        previousSequence = page.checkpoint.cursor.sequence;
        this.#dependencies.runBudget.pagesObserved += 1;
        pages += 1;
        this.#assertActive();
        yield page;
      }
    } finally {
      closeIterator(iterator);
    }
  }

  #fail(code: ConnectorHostErrorCode): never {
    const failure = hostError(code);
    this.#failure = failure;
    throw failure;
  }

  #failConnector(error: SourceConnectorFailure): never {
    const failure = hostErrorFromSourceFailure(error, "poll");
    this.#failure = failure;
    throw failure;
  }

  #assertActive(): void {
    if (this.#dependencies.cancellation.cancelled) this.#fail("cancelled");
    if (
      this.#dependencies.clock.now().getTime() >= this.#dependencies.deadlineMs
    ) {
      this.#fail("deadline-exceeded");
    }
  }
}

function rawEventsLength(value: unknown): number | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  try {
    const events = (value as Record<string, unknown>)["events"];
    return Array.isArray(events) ? events.length : null;
  } catch {
    return null;
  }
}

type JsonSnapshot =
  | { readonly status: "accepted"; readonly value: unknown }
  | { readonly status: "invalid" | "too-large" };

function snapshotJson(
  value: unknown,
  limits: ConnectorHostLimits,
): JsonSnapshot {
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
  let characters = 0;
  let nodes = 0;
  const visited = new WeakSet<object>();
  try {
    while (pending.length > 0) {
      const current = pending.pop();
      if (current === undefined) break;
      nodes += 1;
      if (nodes > limits.maxPageNodes || current.depth > limits.maxJsonDepth) {
        return { status: "too-large" };
      }
      if (typeof current.value === "string") {
        characters += current.value.length;
        if (characters > limits.maxPageChars) {
          return { status: "too-large" };
        }
        current.assign(current.value);
      } else if (Array.isArray(current.value)) {
        if (visited.has(current.value)) return { status: "too-large" };
        visited.add(current.value);
        const length = current.value.length;
        if (
          !Number.isSafeInteger(length) ||
          length < 0 ||
          length > limits.maxPageNodes - nodes - pending.length
        ) {
          return { status: "too-large" };
        }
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
        if (keys.length > limits.maxPageNodes - nodes - pending.length) {
          return { status: "too-large" };
        }
        for (let index = keys.length - 1; index >= 0; index -= 1) {
          const key = keys[index];
          if (key === undefined) continue;
          characters += key.length;
          if (characters > limits.maxPageChars) {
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

function closeIterator(iterator: AsyncIterator<SourcePage>): void {
  if (iterator.return === undefined) return;
  try {
    void Promise.resolve(iterator.return()).catch(() => undefined);
  } catch {
    // A connector cleanup error is intentionally not observable at this boundary.
  }
}
