import {
  AuthStateSchema,
  ConnectorConfigSchema,
  assertSpaceContext,
  type AuthState,
} from "@memory-cortex/contracts";
import { parseSourceConnectorFailure } from "@memory-cortex/connector-sdk";
import {
  ConnectorIngestService,
  IngestServiceError,
  scrubMetadata,
  type SourceMetadata,
} from "@memory-cortex/core";

import { BoundedSourceConnector } from "./bounded-connector.js";
import {
  awaitBackoff,
  awaitBoundary,
  linkedCancellation,
  NEVER_CANCELLED,
} from "./control.js";
import {
  ConnectorHostError,
  hostError,
  hostErrorFromSourceFailure,
  type ConnectorHostErrorCode,
} from "./errors.js";
import { validateConnectorDefinition } from "./manifest.js";
import type {
  ConnectorAuthenticationOptions,
  ConnectorAuthenticationRequest,
  ConnectorCancellationSignal,
  ConnectorHostDependencies,
  ConnectorHostDiagnostic,
  ConnectorHostLimits,
  ConnectorHostRunResult,
  ConnectorRunOptions,
} from "./types.js";

const DEFAULT_LIMITS: ConnectorHostLimits = Object.freeze({
  maxPagesPerRun: 100,
  maxEventsPerPage: 500,
  maxEventsPerRun: 5_000,
  maxPageChars: 4_000_000,
  maxPageNodes: 100_000,
  maxJsonDepth: 24,
  maxSourceChars: 2_000_000,
  maxAuthMetadataChars: 16_384,
  pageTimeoutMs: 30_000,
  authenticationTimeoutMs: 60_000,
  runTimeoutMs: 300_000,
  maxAttempts: 3,
  initialBackoffMs: 500,
  maxBackoffMs: 30_000,
});

export class ConnectorHost {
  readonly #dependencies: ConnectorHostDependencies;
  readonly #limits: ConnectorHostLimits;
  readonly #manifest;

  constructor(dependencies: ConnectorHostDependencies) {
    try {
      assertSpaceContext(dependencies.space);
    } catch {
      throw hostError("configuration-invalid", false);
    }
    if (
      dependencies.space.authority !== "connector" ||
      !dependencies.space.capabilities.has("source:read") ||
      !dependencies.space.capabilities.has("source:manage")
    ) {
      throw hostError("configuration-invalid", false);
    }
    this.#dependencies = dependencies;
    this.#manifest = validateConnectorDefinition(dependencies.connector);
    this.#limits = parseLimits(dependencies.limits);
  }

  async authenticate(
    request: ConnectorAuthenticationRequest,
    options: ConnectorAuthenticationOptions = {},
  ): Promise<AuthState> {
    const cancellation = options.cancellation ?? NEVER_CANCELLED;
    try {
      validateConnectorConfig(
        request,
        this.#dependencies.connector.instanceId,
        this.#limits.maxAuthMetadataChars,
      );
    } catch {
      const error = hostError("configuration-invalid", false);
      this.#diagnose("authenticate", error, 1, cancellation);
      throw error;
    }
    const deadlineMs =
      this.#dependencies.clock.now().getTime() +
      this.#limits.authenticationTimeoutMs;
    const operationCancellation = linkedCancellation(cancellation);
    try {
      const state = await awaitBoundary(
        () =>
          this.#dependencies.connector.authenticate({
            cancellation: operationCancellation.signal,
          }),
        {
          clock: this.#dependencies.clock,
          cancellation: operationCancellation.signal,
          deadlineMs,
          operationTimeoutMs: this.#limits.authenticationTimeoutMs,
          timeoutCode: "authentication-failed",
          rejectionCode: "authentication-failed",
          cancelOperation: operationCancellation.cancel,
        },
      );
      const validated = validateAuthState(
        state,
        this.#dependencies.connector.instanceId,
        this.#manifest.authType,
        this.#limits.maxAuthMetadataChars,
      );
      if (operationCancellation.signal.cancelled) {
        operationCancellation.cancel();
        throw hostError("cancelled", false);
      }
      return validated;
    } catch (error) {
      const safe = asHostError(error, "authentication-failed");
      this.#diagnose("authenticate", safe, 1, cancellation);
      throw safe;
    }
  }

  async run(
    options: ConnectorRunOptions = {},
  ): Promise<ConnectorHostRunResult> {
    const cancellation = options.cancellation ?? NEVER_CANCELLED;
    const startedAt = this.#dependencies.clock.now();
    const deadlineMs = startedAt.getTime() + this.#limits.runTimeoutMs;
    let acceptedAt: string;
    try {
      acceptedAt = startedAt.toISOString();
    } catch {
      throw hostError("internal", false);
    }
    const runBudget = { eventsObserved: 0, pagesObserved: 0 };
    let attempt = 0;

    while (attempt < this.#limits.maxAttempts) {
      attempt += 1;
      const operationCancellation = linkedCancellation(cancellation);
      const connector = new BoundedSourceConnector({
        connector: this.#dependencies.connector,
        manifest: this.#manifest,
        clock: this.#dependencies.clock,
        cancellation: operationCancellation.signal,
        cancelOperation: operationCancellation.cancel,
        deadlineMs,
        limits: this.#limits,
        runBudget,
      });
      try {
        const summary = await new ConnectorIngestService({
          space: this.#dependencies.space,
          connector,
          connectorState: this.#dependencies.connectorState,
          writer: this.#dependencies.writer,
          hasher: this.#dependencies.hasher,
          chunkOptions: this.#dependencies.chunkOptions,
          acceptedAt,
          cancellation: operationCancellation.signal,
          maxPagesPerRun: this.#limits.maxPagesPerRun,
          maxSourceChars: this.#limits.maxSourceChars,
        }).run();
        return { ...summary, attempts: attempt };
      } catch (error) {
        operationCancellation.cancel();
        const safe = classifyIngestError(error, connector.consumeFailure());
        const retry = safe.retryable && attempt < this.#limits.maxAttempts;
        this.#diagnose("poll", safe, attempt, cancellation, retry);
        if (!retry) throw safe;
        const backoff = Math.min(
          this.#limits.maxBackoffMs,
          safe.retryAfterMs ??
            this.#limits.initialBackoffMs * 2 ** (attempt - 1),
        );
        try {
          await awaitBackoff(
            backoff,
            this.#dependencies.clock,
            cancellation,
            deadlineMs,
          );
        } catch (backoffError) {
          const boundary = asHostError(backoffError, "internal");
          this.#diagnose("poll", boundary, attempt, cancellation, false);
          throw boundary;
        }
      }
    }
    throw hostError("internal", false);
  }

  #diagnose(
    phase: ConnectorHostDiagnostic["phase"],
    error: ConnectorHostError,
    attempt: number,
    cancellation: ConnectorCancellationSignal,
    retry = false,
  ): void {
    if (this.#dependencies.diagnosticSink === undefined) return;
    const diagnostic: ConnectorHostDiagnostic = Object.freeze({
      phase,
      code: error.code,
      attempt,
      disposition:
        error.code === "cancelled" || cancellation.cancelled
          ? "cancelled"
          : retry
            ? "retry-scheduled"
            : "dead-lettered",
      retryable: error.retryable,
      ...(error.retryAfterMs === undefined
        ? {}
        : { retryAfterMs: error.retryAfterMs }),
    });
    try {
      const pending = this.#dependencies.diagnosticSink.record(diagnostic);
      void Promise.resolve(pending).catch(() => undefined);
    } catch {
      // Diagnostics are best-effort and may not replace the stable host error.
    }
  }
}

function validateConnectorConfig(
  request: ConnectorAuthenticationRequest,
  connectorId: string,
  maxSettingsChars: number,
): void {
  let rawConfig: unknown;
  try {
    rawConfig = request.config;
  } catch {
    throw hostError("configuration-invalid", false);
  }
  const snapshot = snapshotMetadata(rawConfig, maxSettingsChars);
  if (!snapshot.accepted) throw hostError("configuration-invalid", false);

  let parsed: ReturnType<typeof ConnectorConfigSchema.safeParse>;
  try {
    parsed = ConnectorConfigSchema.safeParse(snapshot.value);
  } catch {
    throw hostError("configuration-invalid", false);
  }
  if (!parsed.success || parsed.data.connectorInstanceId !== connectorId) {
    throw hostError("configuration-invalid", false);
  }
  // Serializable settings are non-secret provider configuration only. A
  // connector must receive credential material through a scoped SecretStore.
  const scrubbed = scrubMetadata(parsed.data.settings as SourceMetadata);
  if (scrubbed.findings.length > 0) {
    throw hostError("configuration-invalid", false);
  }
  deepFreeze(parsed.data);
}

function parseLimits(
  overrides: Partial<ConnectorHostLimits> | undefined,
): ConnectorHostLimits {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  for (const value of Object.values(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw hostError("configuration-invalid", false);
    }
  }
  if (
    limits.maxEventsPerRun < limits.maxEventsPerPage ||
    limits.maxBackoffMs < limits.initialBackoffMs
  ) {
    throw hostError("configuration-invalid", false);
  }
  return Object.freeze(limits);
}

function validateAuthState(
  value: unknown,
  connectorId: string,
  authType: "none" | "oauth2" | "password",
  maxMetadataChars: number,
): AuthState {
  const snapshot = snapshotMetadata(value, maxMetadataChars);
  if (!snapshot.accepted) {
    throw hostError("authentication-state-invalid", false);
  }
  let parsed: ReturnType<typeof AuthStateSchema.safeParse>;
  try {
    parsed = AuthStateSchema.safeParse(snapshot.value);
  } catch {
    throw hostError("authentication-state-invalid", false);
  }
  if (!parsed.success) throw hostError("authentication-state-invalid", false);
  if (
    parsed.data.secretRefs.some(
      (reference) => reference.connectorInstanceId !== connectorId,
    ) ||
    (authType === "none" && parsed.data.secretRefs.length > 0) ||
    !uniqueSecretRefs(parsed.data.secretRefs)
  ) {
    throw hostError("authentication-state-invalid", false);
  }
  const scrubbed = scrubMetadata(parsed.data.metadata as SourceMetadata);
  if (scrubbed.findings.length > 0) {
    throw hostError("authentication-state-invalid", false);
  }
  return deepFreeze(parsed.data);
}

function uniqueSecretRefs(refs: AuthState["secretRefs"]): boolean {
  const keys = refs.map(
    (reference) =>
      `${reference.connectorInstanceId}\u0000${reference.provider}\u0000${reference.credentialVersion}\u0000${reference.name}`,
  );
  return new Set(keys).size === keys.length;
}

function snapshotMetadata(
  value: unknown,
  maxCharacters: number,
):
  | { readonly accepted: true; readonly value: unknown }
  | { readonly accepted: false } {
  const maxNodes = 10_000;
  const maxDepth = 24;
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
      if (nodes > maxNodes || current.depth > maxDepth) {
        return { accepted: false };
      }
      if (typeof current.value === "string") {
        characters += current.value.length;
        if (characters > maxCharacters) return { accepted: false };
        current.assign(current.value);
      } else if (Array.isArray(current.value)) {
        const length = current.value.length;
        if (
          visited.has(current.value) ||
          !Number.isSafeInteger(length) ||
          length < 0 ||
          length > maxNodes - nodes - pending.length
        ) {
          return { accepted: false };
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
        if (visited.has(current.value)) return { accepted: false };
        visited.add(current.value);
        const prototype = Object.getPrototypeOf(current.value);
        if (prototype !== Object.prototype && prototype !== null) {
          return { accepted: false };
        }
        const snapshot: Record<string, unknown> = Object.create(null);
        current.assign(snapshot);
        const keys = Object.keys(current.value);
        if (keys.length > maxNodes - nodes - pending.length) {
          return { accepted: false };
        }
        for (let index = keys.length - 1; index >= 0; index -= 1) {
          const key = keys[index];
          if (key === undefined) continue;
          characters += key.length;
          if (characters > maxCharacters) return { accepted: false };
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
    return { accepted: false };
  }
  return { accepted: true, value: root.value };
}

function classifyIngestError(
  error: unknown,
  connectorFailure: ConnectorHostError | null,
): ConnectorHostError {
  if (connectorFailure !== null) return connectorFailure;
  if (!(error instanceof IngestServiceError))
    return hostError("internal", false);
  switch (error.code) {
    case "cancelled":
      return hostError("cancelled", false);
    case "checkpoint-commit-failed":
      return hostError("checkpoint-unavailable");
    case "connector-poll-failed":
      return hostError("provider-unavailable");
    case "invalid-configuration":
      return hostError("configuration-invalid", false);
    case "invalid-page":
      return hostError("page-invalid", false);
    case "page-too-large":
      return hostError("page-too-large", false);
    case "page-preparation-failed":
      return hostError("page-rejected", false);
    case "writer-transport-ambiguous":
      return hostError("commit-ambiguous");
  }
}

function asHostError(
  error: unknown,
  fallback: ConnectorHostErrorCode,
): ConnectorHostError {
  if (error instanceof ConnectorHostError) return error;
  const source = parseSourceConnectorFailure(error);
  if (source !== null)
    return hostErrorFromSourceFailure(source, "authenticate");
  return hostError(fallback);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
