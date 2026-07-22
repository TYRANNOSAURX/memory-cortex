import {
  AuthStateSchema,
  SourcePageSchema,
  parseSourceConnectorFailure,
  type AuthState,
  type ConnectorCancellationSignal,
  type ConnectorCheckpoint,
  type ConnectorJsonValue,
  type SourceConnector,
  type SourceDoc,
  type SourceEvent,
  type SourcePage,
} from "../contract.js";
import { validateConnectorManifest } from "../compatibility.js";
import {
  connectorInstanceProvenance,
  sharesConnectorRuntime,
} from "../instance-provenance.js";

export type MockConnectorHostErrorCode =
  | "authentication-invalid"
  | "cancelled"
  | "checkpoint-invalid"
  | "injected-crash"
  | "page-invalid"
  | "page-too-large"
  | "source-failure";

const MOCK_ERROR_MESSAGES: Readonly<
  Record<MockConnectorHostErrorCode, string>
> = {
  "authentication-invalid": "Connector authentication state is invalid",
  cancelled: "Connector operation was cancelled",
  "checkpoint-invalid": "Connector checkpoint is invalid",
  "injected-crash": "Connector mock host injected a crash",
  "page-invalid": "Connector page is invalid",
  "page-too-large": "Connector page exceeds the mock host budget",
  "source-failure": "Connector source operation failed",
};

export class MockConnectorHostError extends Error {
  constructor(readonly code: MockConnectorHostErrorCode) {
    super(MOCK_ERROR_MESSAGES[code]);
    this.name = "MockConnectorHostError";
    Object.freeze(this);
  }
}

export interface MockConnectorHostLimits {
  readonly maxPages: number;
  readonly maxEventsPerPage: number;
  readonly maxPageCharacters: number;
  readonly maxPageNodes: number;
  readonly maxJsonDepth: number;
}

export interface MockConnectorRunOptions {
  readonly cancellation?: ConnectorCancellationSignal;
  /** Inject once after durable event application and before checkpoint commit. */
  readonly crashAfterApplyAtSequence?: number;
}

export interface MockConnectorRunResult {
  readonly pagesObserved: number;
  readonly pagesApplied: number;
  readonly eventsObserved: number;
  readonly checkpoint: ConnectorCheckpoint | null;
}

const NEVER_CANCELLED: ConnectorCancellationSignal = Object.freeze({
  cancelled: false,
  wait: () => new Promise<void>(() => undefined),
});

const DEFAULT_LIMITS: MockConnectorHostLimits = Object.freeze({
  maxPages: 100,
  maxEventsPerPage: 500,
  maxPageCharacters: 4_000_000,
  maxPageNodes: 100_000,
  maxJsonDepth: 24,
});

const SAFE_INSTANCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u;

/**
 * Framework-neutral in-memory host for connector author tests. It performs no
 * Memory Cortex installation, networking, indexing, or provider calls.
 */
export class MockConnectorHost {
  readonly #connector: SourceConnector;
  readonly #connectorType: string;
  readonly #instanceId: string;
  readonly #manifestFingerprint: string;
  readonly #runtimeIdentities: readonly object[];
  readonly #limits: MockConnectorHostLimits;
  readonly #documents = new Map<string, SourceDoc>();
  readonly #appliedPages = new Map<
    string,
    { readonly fingerprint: string; readonly transition: string }
  >();
  readonly #appliedTransitions = new Map<
    string,
    { readonly fingerprint: string; readonly pageId: string }
  >();
  #pendingCommit: {
    readonly fingerprint: string;
    readonly pageId: string;
    readonly transition: string;
  } | null = null;
  #checkpoint: ConnectorCheckpoint | null = null;
  #crashInjected = false;

  constructor(
    connector: SourceConnector,
    limits: Partial<MockConnectorHostLimits> = {},
  ) {
    let manifest: ReturnType<typeof validateConnectorManifest>;
    let connectorType: unknown;
    let instanceId: unknown;
    let authenticate: SourceConnector["authenticate"] | undefined;
    let poll: SourceConnector["poll"] | undefined;
    try {
      if (typeof connector !== "object" || connector === null) {
        throw new MockConnectorHostError("page-invalid");
      }
      manifest = validateConnectorManifest(connector.manifest);
      connectorType = connector.connectorType;
      instanceId = connector.instanceId;
      authenticate = connector.authenticate;
      poll = connector.poll;
    } catch {
      throw new MockConnectorHostError("page-invalid");
    }
    if (
      connectorType !== manifest.connectorType ||
      typeof instanceId !== "string" ||
      !SAFE_INSTANCE_ID.test(instanceId) ||
      typeof authenticate !== "function" ||
      typeof poll !== "function"
    ) {
      throw new MockConnectorHostError("page-invalid");
    }
    this.#connector = connector;
    this.#connectorType = connectorType;
    this.#instanceId = instanceId;
    this.#manifestFingerprint = canonical(
      manifest as unknown as ConnectorJsonValue,
    );
    this.#runtimeIdentities = connectorInstanceProvenance(
      connector,
      authenticate,
      poll,
    );
    this.#limits = parseLimits(limits);
  }

  get checkpoint(): ConnectorCheckpoint | null {
    return this.#checkpoint === null ? null : structuredClone(this.#checkpoint);
  }

  documents(): readonly SourceDoc[] {
    return Object.freeze(
      [...this.#documents.values()]
        .sort((left, right) =>
          left.external_id.localeCompare(right.external_id, "en"),
        )
        .map((document) => structuredClone(document)),
    );
  }

  /** Recreates volatile host/connector state while importing durable mock state. */
  restart(connector: SourceConnector): MockConnectorHost {
    if (connector === this.#connector) {
      throw new MockConnectorHostError("page-invalid");
    }
    const restarted = new MockConnectorHost(connector, this.#limits);
    if (
      restarted.#connectorType !== this.#connectorType ||
      restarted.#instanceId !== this.#instanceId ||
      restarted.#manifestFingerprint !== this.#manifestFingerprint ||
      sharesConnectorRuntime(
        this.#runtimeIdentities,
        restarted.#runtimeIdentities,
      )
    ) {
      throw new MockConnectorHostError("page-invalid");
    }
    for (const [externalId, document] of this.#documents) {
      restarted.#documents.set(externalId, structuredClone(document));
    }
    for (const [pageId, applied] of this.#appliedPages) {
      restarted.#appliedPages.set(pageId, structuredClone(applied));
    }
    for (const [transition, applied] of this.#appliedTransitions) {
      restarted.#appliedTransitions.set(transition, structuredClone(applied));
    }
    restarted.#checkpoint =
      this.#checkpoint === null
        ? null
        : deepFreeze(structuredClone(this.#checkpoint));
    restarted.#pendingCommit =
      this.#pendingCommit === null
        ? null
        : Object.freeze(structuredClone(this.#pendingCommit));
    return restarted;
  }

  async authenticate(
    cancellation: ConnectorCancellationSignal = NEVER_CANCELLED,
  ): Promise<AuthState> {
    assertActive(cancellation);
    let state: unknown;
    try {
      state = await this.#connector.authenticate({ cancellation });
    } catch (error) {
      if (parseSourceConnectorFailure(error) !== null) throw error;
      throw new MockConnectorHostError("source-failure");
    }
    const snapshot = snapshotValue(state, {
      maxCharacters: 16_384,
      maxNodes: 10_000,
      maxDepth: 24,
    });
    if (snapshot.status !== "accepted") {
      throw new MockConnectorHostError("authentication-invalid");
    }
    let parsed: ReturnType<typeof AuthStateSchema.safeParse>;
    try {
      parsed = AuthStateSchema.safeParse(snapshot.value);
    } catch {
      throw new MockConnectorHostError("authentication-invalid");
    }
    if (
      !parsed.success ||
      parsed.data.secretRefs.some(
        (reference) =>
          reference.connectorInstanceId !== this.#connector.instanceId,
      ) ||
      (this.#connector.manifest.authType === "none" &&
        parsed.data.secretRefs.length > 0) ||
      !uniqueSecretRefs(parsed.data.secretRefs)
    ) {
      throw new MockConnectorHostError("authentication-invalid");
    }
    assertActive(cancellation);
    return deepFreeze(parsed.data);
  }

  async run(
    options: MockConnectorRunOptions = {},
  ): Promise<MockConnectorRunResult> {
    const cancellation = options.cancellation ?? NEVER_CANCELLED;
    assertActive(cancellation);
    let pages: AsyncIterable<SourcePage>;
    try {
      pages = this.#connector.poll(this.#checkpoint?.cursor ?? null, {
        cancellation,
      });
    } catch (error) {
      if (parseSourceConnectorFailure(error) !== null) throw error;
      throw new MockConnectorHostError("source-failure");
    }
    let pagesObserved = 0;
    let pagesApplied = 0;
    let eventsObserved = 0;
    try {
      for await (const rawPage of pages) {
        assertActive(cancellation);
        pagesObserved += 1;
        if (pagesObserved > this.#limits.maxPages) {
          throw new MockConnectorHostError("page-too-large");
        }
        const priorSequence = this.#checkpoint?.cursor.sequence ?? -1;
        const page = this.#validatePage(rawPage);
        assertActive(cancellation);
        eventsObserved += page.events.length;
        const fingerprint = canonical(page as unknown as ConnectorJsonValue);
        const transition = `${priorSequence}:${page.checkpoint.cursor.sequence}`;
        const pendingCommit = this.#pendingCommit;
        if (
          pendingCommit !== null &&
          (pendingCommit.fingerprint !== fingerprint ||
            pendingCommit.pageId !== page.checkpoint.pageId ||
            pendingCommit.transition !== transition)
        ) {
          throw new MockConnectorHostError("page-invalid");
        }
        const priorPage = this.#appliedPages.get(page.checkpoint.pageId);
        const priorTransition = this.#appliedTransitions.get(transition);
        if (
          (priorPage !== undefined &&
            (priorPage.fingerprint !== fingerprint ||
              priorPage.transition !== transition)) ||
          (priorTransition !== undefined &&
            (priorTransition.fingerprint !== fingerprint ||
              priorTransition.pageId !== page.checkpoint.pageId))
        ) {
          throw new MockConnectorHostError("page-invalid");
        }
        if (priorPage === undefined && priorTransition === undefined) {
          this.#applyEvents(page.events);
          this.#appliedPages.set(
            page.checkpoint.pageId,
            Object.freeze({ fingerprint, transition }),
          );
          this.#appliedTransitions.set(
            transition,
            Object.freeze({
              fingerprint,
              pageId: page.checkpoint.pageId,
            }),
          );
          this.#pendingCommit = Object.freeze({
            fingerprint,
            pageId: page.checkpoint.pageId,
            transition,
          });
          pagesApplied += 1;
        }
        if (
          options.crashAfterApplyAtSequence ===
            page.checkpoint.cursor.sequence &&
          !this.#crashInjected
        ) {
          this.#crashInjected = true;
          throw new MockConnectorHostError("injected-crash");
        }
        this.#checkpoint = deepFreeze(page.checkpoint);
        this.#pendingCommit = null;
      }
      if (this.#pendingCommit !== null) {
        throw new MockConnectorHostError("page-invalid");
      }
    } catch (error) {
      if (
        error instanceof MockConnectorHostError ||
        parseSourceConnectorFailure(error) !== null
      ) {
        throw error;
      }
      throw new MockConnectorHostError("source-failure");
    }
    return deepFreeze({
      pagesObserved,
      pagesApplied,
      eventsObserved,
      checkpoint: this.checkpoint,
    });
  }

  #validatePage(value: unknown): SourcePage {
    const snapshot = snapshotValue(value, {
      maxCharacters: this.#limits.maxPageCharacters,
      maxNodes: this.#limits.maxPageNodes,
      maxDepth: this.#limits.maxJsonDepth,
    });
    if (snapshot.status !== "accepted") {
      throw new MockConnectorHostError(
        snapshot.status === "invalid" ? "page-invalid" : "page-too-large",
      );
    }
    let parsed: ReturnType<typeof SourcePageSchema.safeParse>;
    try {
      parsed = SourcePageSchema.safeParse(snapshot.value);
    } catch {
      throw new MockConnectorHostError("page-invalid");
    }
    if (!parsed.success) throw new MockConnectorHostError("page-invalid");
    const page = parsed.data;
    const priorSequence = this.#checkpoint?.cursor.sequence ?? -1;
    if (
      page.events.length > this.#limits.maxEventsPerPage ||
      page.checkpoint.connectorId !== this.#connector.instanceId ||
      page.checkpoint.cursor.connectorId !== this.#connector.instanceId ||
      page.checkpoint.cursor.sequence <= priorSequence
    ) {
      throw new MockConnectorHostError("checkpoint-invalid");
    }
    return deepFreeze(page);
  }

  #applyEvents(events: readonly SourceEvent[]): void {
    for (const event of events) {
      if (event.type === "upsert") {
        this.#documents.set(
          event.document.external_id,
          structuredClone(event.document),
        );
      } else {
        this.#documents.delete(event.external_id);
      }
    }
  }
}

function parseLimits(
  overrides: Partial<MockConnectorHostLimits>,
): MockConnectorHostLimits {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  for (const value of Object.values(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new MockConnectorHostError("page-too-large");
    }
  }
  return Object.freeze(limits);
}

function assertActive(cancellation: ConnectorCancellationSignal): void {
  if (cancellation.cancelled) throw new MockConnectorHostError("cancelled");
}

type MockValueSnapshot =
  | { readonly status: "accepted"; readonly value: unknown }
  | { readonly status: "invalid" | "too-large" };

function snapshotValue(
  value: unknown,
  limits: {
    readonly maxCharacters: number;
    readonly maxNodes: number;
    readonly maxDepth: number;
  },
): MockValueSnapshot {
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
      if (nodes > limits.maxNodes || current.depth > limits.maxDepth) {
        return { status: "too-large" };
      }
      if (typeof current.value === "string") {
        characters += current.value.length;
        if (characters > limits.maxCharacters) {
          return { status: "too-large" };
        }
        current.assign(current.value);
      } else if (Array.isArray(current.value)) {
        const length = current.value.length;
        if (
          visited.has(current.value) ||
          !Number.isSafeInteger(length) ||
          length < 0 ||
          length > limits.maxNodes - nodes - pending.length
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
        if (keys.length > limits.maxNodes - nodes - pending.length) {
          return { status: "too-large" };
        }
        for (let index = keys.length - 1; index >= 0; index -= 1) {
          const key = keys[index];
          if (key === undefined) continue;
          characters += key.length;
          if (characters > limits.maxCharacters) {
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

function uniqueSecretRefs(refs: AuthState["secretRefs"]): boolean {
  const keys = refs.map(
    (reference) =>
      `${reference.connectorInstanceId}\u0000${reference.provider}\u0000${reference.credentialVersion}\u0000${reference.name}`,
  );
  return new Set(keys).size === keys.length;
}

function canonical(value: ConnectorJsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Readonly<Record<string, ConnectorJsonValue>>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key] ?? null)}`)
    .join(",")}}`;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
