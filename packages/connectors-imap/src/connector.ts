import {
  SourceConnectorError,
  validateConnectorManifest,
  type AuthState,
  type ConnectorAuthenticationContext,
  type ConnectorCancellationSignal,
  type ConnectorCursor,
  type ConnectorJsonValue as JsonValue,
  type ConnectorManifest,
  type ConnectorPollContext,
  type SourceConnector,
  type SourceEvent,
  type SourcePage,
} from "@memory-cortex/connector-sdk";

import {
  IMAP_MAX_DEDUPE_ENTRIES,
  IMAP_MAX_PAGES_PER_POLL,
  IMAP_MAX_RECONNECTS,
  IMAP_MAX_RETRY_AFTER_MS,
  IMAP_MAX_THROTTLE_RETRIES,
  IMAP_OPERATION_TIMEOUT_MS,
  IMAP_PAGE_SIZE,
  normalizeConfig,
  type NormalizedImapConfig,
} from "./config.js";
import { ImapConnectorError, imapError } from "./errors.js";
import {
  cancelMimeTree,
  compareModSeq,
  messageEnvelope,
  modSequence,
  normalizeImapMessage,
  uidNumber,
  type ImapMessageEnvelope,
} from "./mime.js";
import type {
  ImapConnectRequest,
  ImapConnectorDependencies,
  ImapCredential,
  ImapFetchPolicy,
  ImapFolderSnapshot,
  ImapIncrementalChange,
  ImapIncrementalPage,
  ImapInitialPage,
  ImapMessage,
  ImapOperationContext,
  ImapSession,
  ImapTlsPolicy,
} from "./types.js";

interface NewFolderState {
  readonly folder: string;
  readonly phase: "new";
}

interface InitialFolderState {
  readonly folder: string;
  readonly phase: "initial";
  readonly uidValidity: string;
  readonly baselineUidNext: number;
  readonly baselineHighestModSeq: string;
  readonly scanLastUid: number;
  readonly recentChangeIds: readonly string[];
}

interface IncrementalFolderState {
  readonly folder: string;
  readonly phase: "incremental";
  readonly uidValidity: string;
  readonly uidNext: number;
  readonly lastUid: number;
  readonly highestModSeq: string;
  readonly recentChangeIds: readonly string[];
}

type FolderState = IncrementalFolderState | InitialFolderState | NewFolderState;

interface ImapCursorPosition {
  readonly formatVersion: 1;
  readonly kind: "imap-qresync-mail";
  readonly host: string;
  readonly port: number;
  readonly account: string;
  readonly nextFolderIndex: number;
  readonly folders: readonly FolderState[];
}

interface ParsedCursor {
  readonly sequence: number;
  readonly position: ImapCursorPosition;
}

interface FolderPageResult {
  readonly events: readonly SourceEvent[];
  readonly state: FolderState;
  readonly complete: boolean;
}

type BoundaryResult<T> =
  | { readonly type: "cancelled" }
  | { readonly type: "error"; readonly error: ImapConnectorError }
  | { readonly type: "timeout" }
  | { readonly type: "value"; readonly value: T };

const FETCH_POLICY: ImapFetchPolicy = Object.freeze({
  peek: true,
  bodyParts: "inline-text-only",
  includeAttachments: false,
  includeHeaders: true,
  includeFlags: true,
  includeModSeq: true,
});

const REQUIRED_CAPABILITIES = Object.freeze([
  "UIDPLUS",
  "CONDSTORE",
  "QRESYNC",
]);

export const IMAP_CONNECTOR_TYPE = "memory-cortex.imap";

export const IMAP_CONNECTOR_MANIFEST: ConnectorManifest =
  validateConnectorManifest({
    manifestVersion: 1,
    connectorType: IMAP_CONNECTOR_TYPE,
    sdkCompatibility: {
      minimum: "1.0.0",
      maximumExclusive: "2.0.0",
    },
    displayName: "IMAP QRESYNC mail",
    capabilities: [
      "initial-sync",
      "incremental-sync",
      "deletes",
      "auth-refresh",
    ],
    authType: "password",
    sourceKinds: ["email"],
    configuration: {
      schemaVersion: 1,
      jsonSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        required: ["host", "port", "account", "folders", "source"],
        properties: {
          host: {
            type: "string",
            minLength: 4,
            maxLength: 253,
            pattern:
              "^(?=.{4,253}$)(?=.*[a-z])(?!.*(?:\\.local|\\.internal|\\.localhost)$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$",
          },
          port: { type: "integer", minimum: 1, maximum: 65535 },
          account: {
            type: "string",
            minLength: 1,
            maxLength: 320,
            pattern: "^[A-Za-z0-9._@+~-]+$",
          },
          folders: {
            type: "array",
            minItems: 1,
            maxItems: 64,
            uniqueItems: true,
            "x-memory-cortex-caseInsensitiveUniqueItems": true,
            items: {
              type: "string",
              minLength: 1,
              maxLength: 512,
              pattern: "^(?!\\s)(?!.*\\s$)[^\\u0000-\\u001f\\u007f]+$",
            },
          },
          source: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            pattern: "^[A-Za-z0-9._~:-]+$",
          },
          deleteCircuitBreakerThreshold: {
            type: "integer",
            minimum: 1,
            maximum: IMAP_PAGE_SIZE,
          },
        },
      },
    },
  });

export class ImapMailConnector implements SourceConnector {
  readonly connectorType = IMAP_CONNECTOR_TYPE;
  readonly instanceId: string;
  readonly manifest: ConnectorManifest;
  readonly #dependencies: ImapConnectorDependencies;
  readonly #config: NormalizedImapConfig;

  constructor(dependencies: ImapConnectorDependencies) {
    validateDependencies(dependencies);
    this.#dependencies = dependencies;
    let config;
    try {
      config = dependencies.config;
    } catch {
      throw imapError("configuration-invalid", false);
    }
    this.#config = normalizeConfig(config);
    this.instanceId = this.#config.connectorInstanceId;
    this.manifest = IMAP_CONNECTOR_MANIFEST;
  }

  async authenticate(
    context: ConnectorAuthenticationContext,
  ): Promise<AuthState> {
    assertCancellationActive(context.cancellation);
    return deepFreeze({
      status: "ready" as const,
      secretRefs: [],
      metadata: { transport: "implicit-tls", minimumTls: "TLSv1.2" },
    });
  }

  poll(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext = {
      cancellation: this.#dependencies.cancellation,
    },
  ): AsyncIterable<SourcePage> {
    return this.#pollBoundary(cursor, context.cancellation);
  }

  async *#pollBoundary(
    cursor: ConnectorCursor | null,
    cancellation: ConnectorCancellationSignal,
  ): AsyncIterable<SourcePage> {
    try {
      assertCancellationActive(cancellation);
      for await (const page of this.#pollUnchecked(cursor, cancellation)) {
        assertCancellationActive(cancellation);
        yield page;
      }
    } catch (error) {
      if (error instanceof ImapConnectorError) throw error;
      if (error instanceof SourceConnectorError) {
        throw imapError(error.code, error.retryable, error.retryAfterMs);
      }
      throw imapError("provider-unavailable");
    }
  }

  async *#pollUnchecked(
    cursor: ConnectorCursor | null,
    cancellation: ConnectorCancellationSignal,
  ): AsyncIterable<SourcePage> {
    const parsed = parseCursor(cursor, this.#config, this.instanceId);
    let sequence = parsed.sequence;
    let position = parsed.position;
    const startingFolder = position.nextFolderIndex;

    for (let pages = 0; pages < IMAP_MAX_PAGES_PER_POLL; pages += 1) {
      this.#assertActive(cancellation);
      const index = position.nextFolderIndex;
      const before = position;
      const currentFolder = position.folders[index];
      if (currentFolder === undefined) throw imapError("cursor-invalid", false);
      const result = await this.#runFolderPage(currentFolder, cancellation);
      const folders = [...position.folders];
      folders[index] = result.state;
      Object.freeze(folders);
      const nextFolderIndex = result.complete
        ? (index + 1) % folders.length
        : index;
      position = Object.freeze({
        ...position,
        nextFolderIndex,
        folders,
      });
      sequence += 1;
      const pageId = await this.#pageId(before, position, result.events);
      await this.#assertDeleteBatchAuthorized(
        result.events,
        pageId,
        sequence - 1,
        sequence,
        cancellation,
      );
      this.#assertActive(cancellation);
      const observedAt = observedAtForEvents(result.events);
      const page = deepFreeze({
        events: [...result.events],
        checkpoint: {
          connectorId: this.instanceId,
          cursor: {
            connectorId: this.instanceId,
            position: position as unknown as JsonValue,
            sequence,
          },
          pageId,
          eventCount: result.events.length,
          observedAt,
        },
      });
      yield page;
      if (result.complete && nextFolderIndex === startingFolder) return;
    }
  }

  async #assertDeleteBatchAuthorized(
    events: readonly SourceEvent[],
    pageId: string,
    previousSequence: number,
    nextSequence: number,
    cancellation: ConnectorCancellationSignal,
  ): Promise<void> {
    const deleteCount = events.reduce(
      (count, event) => count + (event.type === "delete" ? 1 : 0),
      0,
    );
    if (deleteCount <= this.#config.deleteCircuitBreakerThreshold) return;

    const proposal = Object.freeze({
      formatVersion: 1 as const,
      connectorInstanceId: this.instanceId,
      pageId,
      previousSequence,
      nextSequence,
      deleteCount,
      eventCount: events.length,
    });
    try {
      const approval = this.#dependencies.deleteBatchApproval;
      if (approval === undefined) throw new Error("approval unavailable");
      const approved = await this.#await(
        Promise.resolve().then(() =>
          Reflect.apply(approval.approveDeleteBatch, approval, [proposal]),
        ),
        cancellation,
      );
      if (
        isRecord(approved) &&
        hasExactKeys(approved, ["approved", "pageId"]) &&
        approved["approved"] === true &&
        approved["pageId"] === pageId
      ) {
        return;
      }
    } catch (error) {
      if (cancellation.cancelled) throw imapError("cancelled", false);
      if (error instanceof ImapConnectorError && error.code === "cancelled") {
        throw error;
      }
    }
    throw imapError(
      "response-too-large",
      false,
      undefined,
      "delete-circuit-breaker",
    );
  }

  async #runFolderPage(
    state: FolderState,
    cancellation: ConnectorCancellationSignal,
  ): Promise<FolderPageResult> {
    let forceRefresh = false;
    let cachedCredential: ImapCredential | undefined;
    let reconnects = 0;
    let throttles = 0;
    for (;;) {
      this.#assertActive(cancellation);
      let session: ImapSession | undefined;
      let credentialKind: ImapCredential["kind"] | undefined;
      let failure: ImapConnectorError | undefined;
      try {
        const credential =
          cachedCredential ??
          (await this.#await(
            this.#credential(forceRefresh, cancellation),
            cancellation,
          ));
        cachedCredential = credential;
        credentialKind = credential.kind;
        session = await this.#connect(credential, cancellation);
        await this.#validateSession(session, cancellation);
        return await this.#folderPage(session, state, cancellation);
      } catch (error) {
        failure = normalizeFailure(error);
      } finally {
        if (session !== undefined) closeSession(session);
      }

      if (
        failure.code === "authentication-failed" &&
        credentialKind === "oauth2" &&
        !forceRefresh
      ) {
        forceRefresh = true;
        cachedCredential = undefined;
        continue;
      }
      if (
        failure.code === "throttled" &&
        throttles < IMAP_MAX_THROTTLE_RETRIES
      ) {
        const retryAfterMs = Math.max(
          1,
          Math.min(
            IMAP_MAX_RETRY_AFTER_MS,
            failure.retryAfterMs ?? 1_000 * 2 ** throttles,
          ),
        );
        throttles += 1;
        await this.#backoff(retryAfterMs, cancellation);
        continue;
      }
      if (
        failure.code === "provider-unavailable" &&
        failure.retryable &&
        reconnects < IMAP_MAX_RECONNECTS
      ) {
        reconnects += 1;
        continue;
      }
      throw failure;
    }
  }

  async #folderPage(
    session: ImapSession,
    state: FolderState,
    cancellation: ConnectorCancellationSignal,
  ): Promise<FolderPageResult> {
    if (state.phase === "incremental") {
      return this.#incrementalPage(session, state, cancellation);
    }
    let initial = state;
    if (initial.phase === "new") {
      const snapshot = validateSnapshot(
        await this.#await(
          session.snapshotFolder(
            initial.folder,
            this.#operationContext(cancellation),
          ),
          cancellation,
        ),
      );
      initial = Object.freeze({
        folder: initial.folder,
        phase: "initial" as const,
        uidValidity: snapshot.uidValidity,
        baselineUidNext: snapshot.uidNext,
        baselineHighestModSeq: snapshot.highestModSeq,
        scanLastUid: 0,
        recentChangeIds: Object.freeze([]),
      });
    }
    return this.#initialPage(session, initial, cancellation);
  }

  async #initialPage(
    session: ImapSession,
    state: InitialFolderState,
    cancellation: ConnectorCancellationSignal,
  ): Promise<FolderPageResult> {
    const raw = await this.#await(
      session.fetchInitialPage(
        Object.freeze({
          folder: state.folder,
          uidValidity: state.uidValidity,
          afterUid: state.scanLastUid,
          beforeUid: state.baselineUidNext,
          maxMessages: IMAP_PAGE_SIZE,
          fetchPolicy: FETCH_POLICY,
          ...this.#operationContext(cancellation),
        }),
      ),
      cancellation,
    );
    const page = validateInitialPage(raw, state);
    const events: SourceEvent[] = [];
    const recent = [...state.recentChangeIds];
    let previousUid = state.scanLastUid;
    try {
      for (const message of page.messages) {
        this.#assertActive(cancellation);
        const envelope = messageEnvelope(message);
        if (
          envelope.uid <= previousUid ||
          envelope.uid > page.lastUid ||
          envelope.uid >= state.baselineUidNext
        ) {
          throw imapError("response-invalid", false);
        }
        previousUid = envelope.uid;
        const identity = await this.#upsertIdentity(state, envelope);
        events.push(
          await normalizeImapMessage(
            message,
            envelope,
            this.#config,
            state.folder,
            state.uidValidity,
            await this.#externalId(
              state.folder,
              state.uidValidity,
              envelope.uid,
            ),
            `imap-revision:${identity}`,
            cancellation,
          ),
        );
        appendRecent(recent, identity);
      }
    } catch (error) {
      for (const message of page.messages) cancelMessageBody(message);
      throw error;
    }
    const nextState: FolderState = page.complete
      ? Object.freeze({
          folder: state.folder,
          phase: "incremental" as const,
          uidValidity: state.uidValidity,
          uidNext: state.baselineUidNext,
          lastUid: Math.max(0, state.baselineUidNext - 1),
          highestModSeq: state.baselineHighestModSeq,
          recentChangeIds: Object.freeze(recent),
        })
      : Object.freeze({
          ...state,
          scanLastUid: page.lastUid,
          recentChangeIds: Object.freeze(recent),
        });
    return { events, state: nextState, complete: page.complete };
  }

  async #incrementalPage(
    session: ImapSession,
    state: IncrementalFolderState,
    cancellation: ConnectorCancellationSignal,
  ): Promise<FolderPageResult> {
    const raw = await this.#await(
      session.fetchIncrementalPage(
        Object.freeze({
          folder: state.folder,
          checkpoint: Object.freeze({
            uidValidity: state.uidValidity,
            uidNext: state.uidNext,
            lastUid: state.lastUid,
            highestModSeq: state.highestModSeq,
          }),
          maxChanges: IMAP_PAGE_SIZE,
          fetchPolicy: FETCH_POLICY,
          ...this.#operationContext(cancellation),
        }),
      ),
      cancellation,
    );
    const page = validateIncrementalPage(raw, state);
    const recent = [...state.recentChangeIds];
    const seen = new Set(recent);
    const events: SourceEvent[] = [];
    try {
      for (const change of page.changes) {
        this.#assertActive(cancellation);
        const processed = await this.#incrementalChange(
          change,
          state,
          page,
          seen,
          cancellation,
        );
        if (processed === null) continue;
        events.push(processed.event);
        seen.add(processed.identity);
        appendRecent(recent, processed.identity);
      }
    } catch (error) {
      cancelIncrementalBodies(page.changes);
      throw error;
    }
    const nextState: IncrementalFolderState = Object.freeze({
      folder: state.folder,
      phase: "incremental",
      uidValidity: state.uidValidity,
      uidNext: page.uidNext,
      lastUid: page.lastUid,
      highestModSeq: page.highestModSeq,
      recentChangeIds: Object.freeze(recent),
    });
    return { events, state: nextState, complete: page.complete };
  }

  async #incrementalChange(
    change: ImapIncrementalChange,
    state: IncrementalFolderState,
    page: ImapIncrementalPage,
    seen: ReadonlySet<string>,
    cancellation: ConnectorCancellationSignal,
  ): Promise<{
    readonly event: SourceEvent;
    readonly identity: string;
  } | null> {
    if (!isRecord(change)) throw imapError("response-invalid", false);
    if (change.type === "upsert") {
      const envelope = messageEnvelope(change.message);
      if (
        envelope.uid >= page.uidNext ||
        compareModSeq(envelope.modSeq, page.highestModSeq) > 0
      ) {
        cancelMessageBody(change.message);
        throw imapError("response-invalid", false);
      }
      const identity = await this.#upsertIdentity(state, envelope);
      if (seen.has(identity)) {
        cancelMessageBody(change.message);
        return null;
      }
      return {
        identity,
        event: await normalizeImapMessage(
          change.message,
          envelope,
          this.#config,
          state.folder,
          state.uidValidity,
          await this.#externalId(state.folder, state.uidValidity, envelope.uid),
          `imap-revision:${identity}`,
          cancellation,
        ),
      };
    }
    if (change.type !== "vanished" || typeof change.earlier !== "boolean") {
      throw imapError("response-invalid", false);
    }
    const uid = uidNumber(change.uid);
    if (uid >= page.uidNext) throw imapError("response-invalid", false);
    const identity = await this.#digest({
      domain: "memory-cortex:imap:vanished-revision:v1",
      connectorInstanceId: this.instanceId,
      host: this.#config.host,
      account: this.#config.account,
      folder: state.folder,
      uidValidity: state.uidValidity,
      uid,
    });
    if (seen.has(identity)) return null;
    return {
      identity,
      event: {
        type: "delete",
        external_id: await this.#externalId(
          state.folder,
          state.uidValidity,
          uid,
        ),
        revision: `imap-expunged:${identity}`,
      },
    };
  }

  async #upsertIdentity(
    state: InitialFolderState | IncrementalFolderState,
    envelope: ImapMessageEnvelope,
  ): Promise<string> {
    return this.#digest({
      domain: "memory-cortex:imap:upsert-revision:v1",
      connectorInstanceId: this.instanceId,
      host: this.#config.host,
      account: this.#config.account,
      folder: state.folder,
      uidValidity: state.uidValidity,
      uid: envelope.uid,
      modSeq: envelope.modSeq,
      flags: [...envelope.flags],
    });
  }

  async #externalId(
    folder: string,
    uidValidity: string,
    uid: number,
  ): Promise<string> {
    const digest = await this.#digest({
      domain: "memory-cortex:imap:external-id:v1",
      connectorInstanceId: this.instanceId,
      host: this.#config.host,
      account: this.#config.account,
      folder,
      uidValidity,
      uid,
    });
    return `imap:${digest}`;
  }

  async #pageId(
    before: ImapCursorPosition,
    after: ImapCursorPosition,
    events: readonly SourceEvent[],
  ): Promise<string> {
    const digest = await this.#digest({
      domain: "memory-cortex:imap:page-id:v1",
      connectorInstanceId: this.instanceId,
      before: before as unknown as JsonValue,
      after: after as unknown as JsonValue,
      events: eventIdentity(events),
    });
    return `imap-page:${digest}`;
  }

  async #digest(value: JsonValue): Promise<string> {
    let digest: string;
    try {
      digest = await this.#dependencies.hasher.digestJson(value, "sha-256");
    } catch {
      throw imapError("provider-unavailable");
    }
    if (
      typeof digest !== "string" ||
      digest.length < 8 ||
      digest.length > 512 ||
      !isSafeDigest(digest)
    ) {
      throw imapError("provider-unavailable");
    }
    return digest;
  }

  async #credential(
    forceRefresh: boolean,
    cancellation: ConnectorCancellationSignal,
  ): Promise<ImapCredential> {
    let value: unknown;
    try {
      value = await this.#dependencies.secrets.getCredential({
        host: this.#config.host,
        account: this.#config.account,
        forceRefresh,
        timeoutMs: IMAP_OPERATION_TIMEOUT_MS,
        cancellation,
      });
    } catch (error) {
      throw normalizeFailure(error);
    }
    if (
      !isRecord(value) ||
      !hasExactKeys(value, ["kind", "value"]) ||
      (value["kind"] !== "password" &&
        value["kind"] !== "app-password" &&
        value["kind"] !== "oauth2") ||
      typeof value["value"] !== "string" ||
      value["value"].length < 8 ||
      value["value"].length > 16_384 ||
      value["value"].includes("\r") ||
      value["value"].includes("\n") ||
      value["value"].includes("\u0000")
    ) {
      throw imapError("authentication-failed", false);
    }
    return Object.freeze({ kind: value["kind"], value: value["value"] });
  }

  #connectRequest(
    credential: ImapCredential,
    cancellation: ConnectorCancellationSignal,
  ): ImapConnectRequest {
    const tls: ImapTlsPolicy = Object.freeze({
      mode: "implicit-tls",
      allowStartTls: false,
      rejectUnauthorized: true,
      serverName: this.#config.host,
      minimumVersion: "TLSv1.2",
    });
    return Object.freeze({
      host: this.#config.host,
      port: this.#config.port,
      account: this.#config.account,
      credential,
      tls,
      timeoutMs: IMAP_OPERATION_TIMEOUT_MS,
      cancellation,
    });
  }

  async #connect(
    credential: ImapCredential,
    cancellation: ConnectorCancellationSignal,
  ): Promise<ImapSession> {
    const pending = this.#dependencies.client.connect(
      this.#connectRequest(credential, cancellation),
    );
    let abandoned = false;
    let resolved: ImapSession | undefined;
    let closed = false;
    const closeOnce = (session: ImapSession): void => {
      if (closed) return;
      closed = true;
      closeSession(session);
    };
    const tracked = Promise.resolve(pending).then((session) => {
      resolved = session;
      if (abandoned) closeOnce(session);
      return session;
    });
    try {
      return await this.#await(tracked, cancellation);
    } catch (error) {
      abandoned = true;
      if (resolved !== undefined) closeOnce(resolved);
      throw error;
    }
  }

  async #validateSession(
    session: ImapSession,
    cancellation: ConnectorCancellationSignal,
  ): Promise<void> {
    if (
      !isRecord(session) ||
      typeof session.security !== "function" ||
      typeof session.capabilities !== "function" ||
      typeof session.snapshotFolder !== "function" ||
      typeof session.fetchInitialPage !== "function" ||
      typeof session.fetchIncrementalPage !== "function" ||
      typeof session.close !== "function"
    ) {
      throw imapError("response-invalid", false);
    }
    const context = this.#operationContext(cancellation);
    const security = await this.#await(session.security(context), cancellation);
    validateSecurity(security, this.#config.host);
    const capabilities = await this.#await(
      session.capabilities(context),
      cancellation,
    );
    validateCapabilities(capabilities);
  }

  #operationContext(
    cancellation: ConnectorCancellationSignal,
  ): ImapOperationContext {
    return Object.freeze({
      timeoutMs: IMAP_OPERATION_TIMEOUT_MS,
      cancellation,
    });
  }

  async #await<T>(
    operation: Promise<T>,
    cancellation: ConnectorCancellationSignal,
  ): Promise<T> {
    this.#assertActive(cancellation);
    const result = await Promise.race<BoundaryResult<T>>([
      operation.then<BoundaryResult<T>, BoundaryResult<T>>(
        (value) => ({ type: "value", value }),
        (error: unknown) => ({ type: "error", error: normalizeFailure(error) }),
      ),
      this.#dependencies.clock
        .sleep(IMAP_OPERATION_TIMEOUT_MS)
        .then<BoundaryResult<T>, BoundaryResult<T>>(
          () => ({ type: "timeout" }),
          () => ({ type: "timeout" }),
        ),
      cancellation.wait().then<BoundaryResult<T>, BoundaryResult<T>>(
        () => ({ type: "cancelled" }),
        () => ({ type: "cancelled" }),
      ),
    ]);
    if (result.type === "cancelled" || cancellation.cancelled) {
      throw imapError("cancelled", false);
    }
    if (result.type === "value") return result.value;
    if (result.type === "error") throw result.error;
    throw imapError("provider-unavailable", true);
  }

  async #backoff(
    milliseconds: number,
    cancellation: ConnectorCancellationSignal,
  ): Promise<void> {
    this.#assertActive(cancellation);
    const result = await Promise.race([
      this.#dependencies.clock.sleep(milliseconds).then(
        () => "elapsed" as const,
        () => "sleep-error" as const,
      ),
      cancellation.wait().then(
        () => "cancelled" as const,
        () => "cancelled" as const,
      ),
    ]);
    if (result === "cancelled" || cancellation.cancelled) {
      throw imapError("cancelled", false);
    }
    if (result === "elapsed") return;
    throw imapError("provider-unavailable", false);
  }

  #assertActive(cancellation: ConnectorCancellationSignal): void {
    assertCancellationActive(cancellation);
  }
}

function parseCursor(
  cursor: ConnectorCursor | null,
  config: NormalizedImapConfig,
  connectorId: string,
): ParsedCursor {
  try {
    if (cursor === null) {
      const folders: FolderState[] = config.folders.map((folder) =>
        Object.freeze({ folder, phase: "new" as const }),
      );
      Object.freeze(folders);
      return {
        sequence: 0,
        position: Object.freeze({
          formatVersion: 1,
          kind: "imap-qresync-mail",
          host: config.host,
          port: config.port,
          account: config.account,
          nextFolderIndex: 0,
          folders,
        }),
      };
    }
    if (
      cursor.connectorId !== connectorId ||
      !Number.isSafeInteger(cursor.sequence) ||
      cursor.sequence < 0 ||
      !isRecord(cursor.position) ||
      !hasExactKeys(cursor.position, [
        "formatVersion",
        "kind",
        "host",
        "port",
        "account",
        "nextFolderIndex",
        "folders",
      ]) ||
      cursor.position["formatVersion"] !== 1 ||
      cursor.position["kind"] !== "imap-qresync-mail" ||
      cursor.position["host"] !== config.host ||
      cursor.position["port"] !== config.port ||
      cursor.position["account"] !== config.account ||
      !Array.isArray(cursor.position["folders"]) ||
      cursor.position["folders"].length !== config.folders.length ||
      !Number.isSafeInteger(cursor.position["nextFolderIndex"]) ||
      (cursor.position["nextFolderIndex"] as number) < 0 ||
      (cursor.position["nextFolderIndex"] as number) >= config.folders.length
    ) {
      throw imapError("cursor-invalid", false);
    }
    const folders = cursor.position["folders"].map((value, index) => {
      const configuredFolder = config.folders[index];
      if (configuredFolder === undefined) {
        throw imapError("cursor-invalid", false);
      }
      return parseFolderState(value, configuredFolder);
    });
    Object.freeze(folders);
    return {
      sequence: cursor.sequence,
      position: Object.freeze({
        formatVersion: 1,
        kind: "imap-qresync-mail",
        host: config.host,
        port: config.port,
        account: config.account,
        nextFolderIndex: cursor.position["nextFolderIndex"] as number,
        folders,
      }),
    };
  } catch (error) {
    if (error instanceof ImapConnectorError) throw error;
    throw imapError("cursor-invalid", false);
  }
}

function parseFolderState(value: unknown, folder: string): FolderState {
  if (!isRecord(value) || value["folder"] !== folder) {
    throw imapError("cursor-invalid", false);
  }
  if (value["phase"] === "new") {
    if (!hasExactKeys(value, ["folder", "phase"])) {
      throw imapError("cursor-invalid", false);
    }
    return Object.freeze({ folder, phase: "new" });
  }
  const recentChangeIds = cursorDedupe(value["recentChangeIds"]);
  if (value["phase"] === "initial") {
    if (
      !hasExactKeys(value, [
        "folder",
        "phase",
        "uidValidity",
        "baselineUidNext",
        "baselineHighestModSeq",
        "scanLastUid",
        "recentChangeIds",
      ])
    ) {
      throw imapError("cursor-invalid", false);
    }
    const baselineUidNext = cursorUidNext(value["baselineUidNext"]);
    const scanLastUid = cursorLastUid(value["scanLastUid"]);
    if (scanLastUid >= baselineUidNext) {
      throw imapError("cursor-invalid", false);
    }
    return Object.freeze({
      folder,
      phase: "initial",
      uidValidity: cursorUidValidity(value["uidValidity"]),
      baselineUidNext,
      baselineHighestModSeq: cursorModSequence(value["baselineHighestModSeq"]),
      scanLastUid,
      recentChangeIds,
    });
  }
  if (
    value["phase"] !== "incremental" ||
    !hasExactKeys(value, [
      "folder",
      "phase",
      "uidValidity",
      "uidNext",
      "lastUid",
      "highestModSeq",
      "recentChangeIds",
    ])
  ) {
    throw imapError("cursor-invalid", false);
  }
  const uidNext = cursorUidNext(value["uidNext"]);
  const lastUid = cursorLastUid(value["lastUid"]);
  if (lastUid >= uidNext) throw imapError("cursor-invalid", false);
  return Object.freeze({
    folder,
    phase: "incremental",
    uidValidity: cursorUidValidity(value["uidValidity"]),
    uidNext,
    lastUid,
    highestModSeq: cursorModSequence(value["highestModSeq"]),
    recentChangeIds,
  });
}

function validateSnapshot(value: unknown): ImapFolderSnapshot {
  if (!isRecord(value)) throw imapError("response-invalid", false);
  return Object.freeze({
    uidValidity: responseUidValidity(value["uidValidity"]),
    uidNext: responseUidNext(value["uidNext"]),
    highestModSeq: modSequence(value["highestModSeq"]),
  });
}

function validateInitialPage(
  value: unknown,
  state: InitialFolderState,
): ImapInitialPage {
  if (
    !isRecord(value) ||
    value["uidValidity"] !== state.uidValidity ||
    typeof value["complete"] !== "boolean" ||
    !Array.isArray(value["messages"])
  ) {
    if (
      isRecord(value) &&
      typeof value["uidValidity"] === "string" &&
      isUidValidity(value["uidValidity"])
    ) {
      throw imapError("cursor-expired", false);
    }
    throw imapError("response-invalid", false);
  }
  if (value["messages"].length > IMAP_PAGE_SIZE) {
    throw imapError("response-too-large", false);
  }
  const lastUid = responseLastUid(value["lastUid"]);
  if (
    lastUid < state.scanLastUid ||
    lastUid >= state.baselineUidNext ||
    (!value["complete"] && lastUid === state.scanLastUid)
  ) {
    throw imapError("response-invalid", false);
  }
  return {
    uidValidity: state.uidValidity,
    lastUid,
    complete: value["complete"],
    messages: value["messages"] as unknown as readonly ImapMessage[],
  };
}

function validateIncrementalPage(
  value: unknown,
  state: IncrementalFolderState,
): ImapIncrementalPage {
  if (!isRecord(value)) throw imapError("response-invalid", false);
  if (value["uidValidity"] !== state.uidValidity) {
    if (
      typeof value["uidValidity"] === "string" &&
      isUidValidity(value["uidValidity"])
    ) {
      throw imapError("cursor-expired", false);
    }
    throw imapError("response-invalid", false);
  }
  if (
    typeof value["complete"] !== "boolean" ||
    !Array.isArray(value["changes"])
  ) {
    throw imapError("response-invalid", false);
  }
  if (value["changes"].length > IMAP_PAGE_SIZE) {
    throw imapError("response-too-large", false);
  }
  const uidNext = responseUidNext(value["uidNext"]);
  const lastUid = responseLastUid(value["lastUid"]);
  const highestModSeq = modSequence(value["highestModSeq"]);
  if (
    uidNext < state.uidNext ||
    lastUid < state.lastUid ||
    lastUid >= uidNext ||
    compareModSeq(highestModSeq, state.highestModSeq) < 0 ||
    (!value["complete"] &&
      lastUid === state.lastUid &&
      compareModSeq(highestModSeq, state.highestModSeq) === 0)
  ) {
    throw imapError("response-invalid", false);
  }
  return {
    uidValidity: state.uidValidity,
    uidNext,
    lastUid,
    highestModSeq,
    complete: value["complete"],
    changes: value["changes"] as unknown as readonly ImapIncrementalChange[],
  };
}

function validateSecurity(value: unknown, host: string): void {
  if (
    !isRecord(value) ||
    value["encrypted"] !== true ||
    value["peerVerified"] !== true ||
    value["serverName"] !== host ||
    (value["protocol"] !== "TLSv1.2" && value["protocol"] !== "TLSv1.3")
  ) {
    throw imapError("permission-denied", false);
  }
}

function validateCapabilities(value: unknown): void {
  if (!Array.isArray(value)) throw imapError("response-invalid", false);
  if (value.length > 128) throw imapError("response-too-large", false);
  const capabilities = new Set<string>();
  for (const capability of value) {
    if (
      typeof capability !== "string" ||
      capability.length < 1 ||
      capability.length > 128 ||
      !/^[A-Za-z0-9=._-]+$/u.test(capability)
    ) {
      throw imapError("response-invalid", false);
    }
    capabilities.add(capability.toUpperCase());
  }
  if (
    (!capabilities.has("IMAP4REV1") && !capabilities.has("IMAP4REV2")) ||
    REQUIRED_CAPABILITIES.some((capability) => !capabilities.has(capability))
  ) {
    throw imapError("permission-denied", false);
  }
}

function normalizeFailure(error: unknown): ImapConnectorError {
  if (error instanceof SourceConnectorError) {
    const retryAfterMs =
      error.code === "throttled" && error.retryAfterMs !== undefined
        ? Math.min(IMAP_MAX_RETRY_AFTER_MS, error.retryAfterMs)
        : undefined;
    return imapError(error.code, error.retryable, retryAfterMs);
  }
  return imapError("provider-unavailable");
}

function closeSession(session: ImapSession): void {
  try {
    const pending = session.close();
    void Promise.resolve(pending).catch(() => undefined);
  } catch {
    // Best-effort cleanup never replaces the fixed outward error.
  }
}

function cancelMessageBody(value: unknown): void {
  try {
    if (isRecord(value)) cancelMimeTree(value["mime"]);
  } catch {
    // Best-effort cancellation never replaces the fixed outward error.
  }
}

function cancelIncrementalBodies(
  changes: readonly ImapIncrementalChange[],
): void {
  for (const change of changes) {
    if (isRecord(change) && change["type"] === "upsert") {
      cancelMessageBody(change["message"]);
    }
  }
}

function appendRecent(values: string[], value: string): void {
  const existing = values.indexOf(value);
  if (existing >= 0) values.splice(existing, 1);
  values.push(value);
  if (values.length > IMAP_MAX_DEDUPE_ENTRIES) {
    values.splice(0, values.length - IMAP_MAX_DEDUPE_ENTRIES);
  }
}

function cursorDedupe(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > IMAP_MAX_DEDUPE_ENTRIES) {
    throw imapError("cursor-invalid", false);
  }
  const seen = new Set<string>();
  for (const item of value) {
    if (
      typeof item !== "string" ||
      item.length < 8 ||
      item.length > 512 ||
      !isSafeDigest(item) ||
      seen.has(item)
    ) {
      throw imapError("cursor-invalid", false);
    }
    seen.add(item);
  }
  return Object.freeze([...seen]);
}

function cursorUidValidity(value: unknown): string {
  try {
    return responseUidValidity(value);
  } catch {
    throw imapError("cursor-invalid", false);
  }
}

function cursorModSequence(value: unknown): string {
  try {
    return modSequence(value);
  } catch {
    throw imapError("cursor-invalid", false);
  }
}

function responseUidValidity(value: unknown): string {
  if (!isUidValidity(value)) {
    throw imapError("response-invalid", false);
  }
  return value;
}

function isUidValidity(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[1-9][0-9]{0,9}$/u.test(value) &&
    Number(value) <= 4_294_967_295
  );
}

function cursorUidNext(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 1 ||
    (value as number) > 4_294_967_296
  ) {
    throw imapError("cursor-invalid", false);
  }
  return value as number;
}

function responseUidNext(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 1 ||
    (value as number) > 4_294_967_296
  ) {
    throw imapError("response-invalid", false);
  }
  return value as number;
}

function cursorLastUid(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 0 ||
    (value as number) > 4_294_967_295
  ) {
    throw imapError("cursor-invalid", false);
  }
  return value as number;
}

function responseLastUid(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 0 ||
    (value as number) > 4_294_967_295
  ) {
    throw imapError("response-invalid", false);
  }
  return value as number;
}

function eventIdentity(events: readonly SourceEvent[]): string[] {
  return events.map((event) =>
    event.type === "upsert"
      ? `u:${event.document.external_id}:${event.revision}`
      : `d:${event.external_id}:${event.revision}`,
  );
}

const CHECKPOINT_EPOCH = "1970-01-01T00:00:00.000Z";

function observedAtForEvents(events: readonly SourceEvent[]): string {
  let observedAt = CHECKPOINT_EPOCH;
  for (const event of events) {
    if (event.type === "upsert" && event.document.timestamp > observedAt) {
      observedAt = event.document.timestamp;
    }
  }
  return observedAt;
}

function isSafeDigest(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function hasExactKeys(
  value: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return (
    actual.length === expected.length &&
    expected.every((key, index) => actual[index] === key)
  );
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) {
    return value;
  }
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertCancellationActive(
  cancellation: ConnectorCancellationSignal,
): void {
  try {
    if (
      typeof cancellation?.wait !== "function" ||
      typeof cancellation.cancelled !== "boolean" ||
      cancellation.cancelled
    ) {
      throw imapError("cancelled", false);
    }
  } catch (error) {
    if (error instanceof ImapConnectorError) throw error;
    throw imapError("provider-unavailable", false);
  }
}

function validateDependencies(dependencies: ImapConnectorDependencies): void {
  try {
    if (
      typeof dependencies.client?.connect !== "function" ||
      typeof dependencies.secrets?.getCredential !== "function" ||
      typeof dependencies.hasher?.digestJson !== "function" ||
      typeof dependencies.clock?.now !== "function" ||
      typeof dependencies.clock?.sleep !== "function" ||
      typeof dependencies.cancellation?.wait !== "function" ||
      typeof dependencies.cancellation?.cancelled !== "boolean" ||
      (dependencies.deleteBatchApproval !== undefined &&
        typeof dependencies.deleteBatchApproval?.approveDeleteBatch !==
          "function")
    ) {
      throw imapError("configuration-invalid", false);
    }
  } catch (error) {
    if (error instanceof ImapConnectorError) throw error;
    throw imapError("configuration-invalid", false);
  }
}
