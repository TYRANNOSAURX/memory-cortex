import {
  ImapFlow,
  type DownloadObject,
  type ExpungeEvent,
  type FetchMessageObject,
  type FetchOptions,
  type FetchQueryObject,
  type ImapFlowOptions,
  type MailboxLockObject,
  type MailboxObject,
  type MessageEnvelopeObject,
  type MessageStructureObject,
  type SearchObject,
  type SequenceString,
} from "imapflow";

import {
  IMAP_MAX_BODY_BYTES,
  IMAP_MAX_MIME_DEPTH,
  IMAP_MAX_MIME_PARTS,
  IMAP_MAX_RETRY_AFTER_MS,
} from "./config.js";
import { ImapConnectorError, imapError } from "./errors.js";
import type {
  ImapCancellationSignal,
  ImapClient,
  ImapConnectRequest,
  ImapFolderSnapshot,
  ImapHeader,
  ImapIncrementalChange,
  ImapIncrementalPage,
  ImapIncrementalPageRequest,
  ImapInitialPage,
  ImapInitialPageRequest,
  ImapMessage,
  ImapMimePart,
  ImapOperationContext,
  ImapSecurityState,
  ImapSession,
} from "./types.js";

const INITIAL_UID_WINDOW = 10_000;
const MAX_IMAP_LINE_BYTES = 1_048_576;
const MAX_IMAP_LITERAL_BYTES = IMAP_MAX_BODY_BYTES + 65_536;
const BODY_DOWNLOAD_BYTES = IMAP_MAX_BODY_BYTES + 1;
const BODY_DOWNLOAD_CHUNK_BYTES = 65_536;
const MAX_UINT32 = 4_294_967_295;
const MAX_UID_NEXT = MAX_UINT32 + 1;

const METADATA_QUERY: Readonly<FetchQueryObject> = Object.freeze({
  uid: true,
  flags: true,
  envelope: true,
  bodyStructure: true,
  internalDate: true,
});

interface ImapFlowTlsSocket {
  readonly encrypted?: boolean;
  readonly authorized?: boolean;
  readonly servername?: string | false;
  readonly destroyed?: boolean;
  getProtocol?(): string | null;
}

interface QresyncMailboxObject extends MailboxObject {
  readonly qresync?: boolean;
}

interface QresyncMailboxOpenOptions {
  readonly readOnly: true;
  readonly description?: string;
  readonly uidValidity: bigint;
  readonly changedSince: bigint;
}

/**
 * The minimal ImapFlow surface used by this adapter. The published ImapFlow
 * declarations intentionally omit the internal QRESYNC SELECT arguments even
 * though the implementation accepts them, so that one overload is narrowed
 * here instead of weakening the package with `any`.
 */
export interface ImapFlowWireClient {
  readonly secureConnection: boolean;
  readonly capabilities: ReadonlyMap<string, boolean | number>;
  readonly enabled: ReadonlySet<string>;
  readonly usable: boolean;
  readonly mailbox: MailboxObject | false;
  readonly socket?: ImapFlowTlsSocket | false;
  connect(): Promise<void>;
  logout(): Promise<void>;
  close(): void;
  mailboxOpen(
    path: string | string[],
    options?: QresyncMailboxOpenOptions,
  ): Promise<QresyncMailboxObject>;
  getMailboxLock(
    path: string | string[],
    options?: {
      readonly readOnly?: boolean;
      readonly description?: string;
      readonly acquireTimeout?: number;
      readonly maxLockHoldTime?: number | false;
    },
  ): Promise<MailboxLockObject>;
  fetch(
    range: SequenceString | number[] | SearchObject,
    query: FetchQueryObject,
    options?: FetchOptions,
  ): AsyncIterableIterator<FetchMessageObject>;
  download(
    range: SequenceString,
    part?: string,
    options?: {
      readonly uid?: boolean;
      readonly maxBytes?: number;
      readonly chunkSize?: number;
    },
  ): Promise<DownloadObject>;
}

export interface ImapFlowFactory {
  create(options: ImapFlowOptions): ImapFlowWireClient;
}

interface VanishedCollector {
  readonly folder: string;
  readonly maximum: number;
  readonly values: Map<number, boolean>;
  invalid: boolean;
  overflow: boolean;
}

interface ExpungeState {
  active?: VanishedCollector;
}

interface MetadataResult {
  readonly rows: readonly FetchMessageObject[];
  readonly overflow: boolean;
}

interface BodyStreamState {
  cancelled: boolean;
  stream?: ClosableByteStream;
}

interface ClosableByteStream extends AsyncIterable<Uint8Array> {
  readonly destroyed?: boolean;
  destroy(error?: Error): unknown;
}

type BoundaryResult<T> =
  | { readonly type: "cancelled" }
  | { readonly type: "error"; readonly error: unknown }
  | { readonly type: "timeout" }
  | { readonly type: "value"; readonly value: T };

const DEFAULT_FACTORY: ImapFlowFactory = Object.freeze({
  create(options: ImapFlowOptions) {
    return new ImapFlow(options) as unknown as ImapFlowWireClient;
  },
});

/** Concrete production IMAP client backed by the MIT-licensed ImapFlow client. */
export class ImapFlowClient implements ImapClient {
  readonly #factory: ImapFlowFactory;

  constructor(factory: ImapFlowFactory = DEFAULT_FACTORY) {
    if (!isRecord(factory) || typeof factory.create !== "function") {
      throw imapError("configuration-invalid", false);
    }
    this.#factory = factory;
  }

  async connect(request: ImapConnectRequest): Promise<ImapSession> {
    validateConnectRequest(request);
    const expungeState: ExpungeState = {};
    let wire: ImapFlowWireClient;
    try {
      wire = this.#factory.create(
        imapFlowOptions(request, (event) =>
          captureExpunge(expungeState, event),
        ),
      );
    } catch (error) {
      throw mapWireError(error);
    }
    try {
      await withinBoundary(wire.connect(), request, wire);
      return new ImapFlowSession(wire, request.host, expungeState);
    } catch (error) {
      closeWire(wire);
      throw mapWireError(error);
    }
  }
}

class ImapFlowSession implements ImapSession {
  readonly #wire: ImapFlowWireClient;
  readonly #host: string;
  readonly #expungeState: ExpungeState;
  #closed = false;

  constructor(
    wire: ImapFlowWireClient,
    host: string,
    expungeState: ExpungeState,
  ) {
    this.#wire = wire;
    this.#host = host;
    this.#expungeState = expungeState;
  }

  security(context: ImapOperationContext): Promise<ImapSecurityState> {
    return this.#run(context, async () => {
      const socket = this.#wire.socket;
      let protocol: string | null | undefined;
      try {
        protocol = socket === false ? undefined : socket?.getProtocol?.();
      } catch {
        throw imapError("permission-denied", false);
      }
      if (
        this.#wire.secureConnection !== true ||
        socket === undefined ||
        socket === false ||
        socket.encrypted !== true ||
        socket.authorized !== true ||
        (socket.servername !== undefined && socket.servername !== this.#host) ||
        (protocol !== "TLSv1.2" && protocol !== "TLSv1.3")
      ) {
        throw imapError("permission-denied", false);
      }
      return Object.freeze({
        encrypted: true,
        peerVerified: true,
        serverName: this.#host,
        protocol,
      });
    });
  }

  capabilities(context: ImapOperationContext): Promise<readonly string[]> {
    return this.#run(context, async () => {
      const capabilities = new Set<string>();
      for (const key of this.#wire.capabilities.keys()) {
        if (!isCapability(key)) throw imapError("response-invalid", false);
        capabilities.add(key.toUpperCase());
      }
      const enabled = new Set<string>();
      for (const key of this.#wire.enabled) {
        if (!isCapability(key)) throw imapError("response-invalid", false);
        const normalized = key.toUpperCase();
        enabled.add(normalized);
        capabilities.add(normalized);
      }
      if (
        (!capabilities.has("IMAP4REV1") && !capabilities.has("IMAP4REV2")) ||
        !capabilities.has("UIDPLUS") ||
        !capabilities.has("CONDSTORE") ||
        !capabilities.has("QRESYNC") ||
        !enabled.has("CONDSTORE") ||
        !enabled.has("QRESYNC")
      ) {
        throw imapError("permission-denied", false);
      }
      const result = [...capabilities].sort();
      Object.freeze(result);
      return result;
    });
  }

  snapshotFolder(
    folder: string,
    context: ImapOperationContext,
  ): Promise<ImapFolderSnapshot> {
    return this.#run(context, async () => {
      const lock = await this.#lock(folder, context);
      try {
        const mailbox = selectedMailbox(this.#wire, folder);
        return folderSnapshot(mailbox);
      } finally {
        releaseLock(lock);
      }
    });
  }

  fetchInitialPage(request: ImapInitialPageRequest): Promise<ImapInitialPage> {
    return this.#run(request, async () => {
      validateInitialRequest(request);
      const lock = await this.#lock(request.folder, request);
      try {
        const mailbox = selectedMailbox(this.#wire, request.folder);
        assertUidValidity(mailbox, request.uidValidity);
        const finalUid = request.beforeUid - 1;
        if (request.afterUid >= finalUid) {
          return Object.freeze({
            uidValidity: request.uidValidity,
            lastUid: request.afterUid,
            complete: true,
            messages: Object.freeze([]),
          });
        }
        const windowEnd = Math.min(
          finalUid,
          request.afterUid + INITIAL_UID_WINDOW,
        );
        const fetched = await this.#fetchMetadata(
          `${request.afterUid + 1}:${windowEnd}`,
          undefined,
          request.maxMessages + 1,
        );
        const rows = sortedUniqueRows(
          fetched.rows,
          request.afterUid + 1,
          windowEnd,
        );
        const overflow = fetched.overflow || rows.length > request.maxMessages;
        const selected = rows.slice(0, request.maxMessages);
        const lastUid = overflow ? selected.at(-1)?.uid : windowEnd;
        if (lastUid === undefined || lastUid <= request.afterUid) {
          throw imapError("response-invalid", false);
        }
        const messages = selected.map((row) =>
          this.#message(row, request.folder, request.uidValidity, request),
        );
        Object.freeze(messages);
        return Object.freeze({
          uidValidity: request.uidValidity,
          lastUid,
          complete: !overflow && windowEnd === finalUid,
          messages,
        });
      } finally {
        releaseLock(lock);
      }
    });
  }

  fetchIncrementalPage(
    request: ImapIncrementalPageRequest,
  ): Promise<ImapIncrementalPage> {
    return this.#run(request, async () => {
      validateIncrementalRequest(request);
      const lock = await this.#lock(request.folder, request);
      const collector: VanishedCollector = {
        folder: request.folder,
        maximum: request.maxChanges + 1,
        values: new Map(),
        invalid: false,
        overflow: false,
      };
      try {
        this.#expungeState.active = collector;
        const mailbox = await this.#wire.mailboxOpen(request.folder, {
          readOnly: true,
          description: "memory-cortex-qresync",
          uidValidity: parseUidValidity(request.checkpoint.uidValidity),
          changedSince: parseModSeq(request.checkpoint.highestModSeq),
        });
        if (mailbox.uidValidity.toString() !== request.checkpoint.uidValidity) {
          throw imapError("cursor-expired", false);
        }
        if (
          mailbox.qresync !== true ||
          mailbox.readOnly !== true ||
          mailbox.noModseq === true
        ) {
          throw imapError("permission-denied", false);
        }
        const snapshot = folderSnapshot(mailbox);
        if (snapshot.uidNext < request.checkpoint.uidNext) {
          throw imapError("response-invalid", false);
        }
        const boundaryUid = snapshot.uidNext - 1;
        const byUid = new Map<number, FetchMessageObject>();
        let overflow = false;

        const previousEnd = Math.min(request.checkpoint.lastUid, boundaryUid);
        if (previousEnd > 0) {
          const changed = await this.#fetchMetadata(
            `1:${previousEnd}`,
            parseModSeq(request.checkpoint.highestModSeq),
            request.maxChanges + 1,
          );
          overflow ||= changed.overflow;
          mergeRows(byUid, changed.rows, 1, previousEnd);
        }

        const newStart = request.checkpoint.lastUid + 1;
        if (newStart <= boundaryUid) {
          const delivered = await this.#fetchMetadata(
            `${newStart}:${boundaryUid}`,
            undefined,
            request.maxChanges + 1,
          );
          overflow ||= delivered.overflow;
          mergeRows(byUid, delivered.rows, newStart, boundaryUid);
        }

        if (collector.invalid) throw imapError("response-invalid", false);
        overflow ||= collector.overflow;
        for (const uid of collector.values.keys()) byUid.delete(uid);
        if (
          collector.values.size + byUid.size > request.maxChanges ||
          overflow
        ) {
          throw imapError("response-too-large", false);
        }

        const latestMailbox = selectedMailbox(this.#wire, request.folder);
        assertUidValidity(latestMailbox, request.checkpoint.uidValidity);
        let highestModSeq = maximumModSeq(
          request.checkpoint.highestModSeq,
          snapshot.highestModSeq,
          folderSnapshot(latestMailbox).highestModSeq,
        );
        for (const row of byUid.values()) {
          highestModSeq = maximumModSeq(
            highestModSeq,
            metadataModSeq(row).toString(),
          );
        }

        const changes: ImapIncrementalChange[] = [];
        for (const [uid, earlier] of [...collector.values].sort(
          ([left], [right]) => left - right,
        )) {
          if (uid >= snapshot.uidNext) {
            throw imapError("response-invalid", false);
          }
          changes.push(Object.freeze({ type: "vanished", uid, earlier }));
        }
        for (const row of [...byUid.values()].sort(
          (left, right) => left.uid - right.uid,
        )) {
          changes.push(
            Object.freeze({
              type: "upsert",
              message: this.#message(
                row,
                request.folder,
                request.checkpoint.uidValidity,
                request,
              ),
            }),
          );
        }
        Object.freeze(changes);
        return Object.freeze({
          uidValidity: request.checkpoint.uidValidity,
          uidNext: snapshot.uidNext,
          lastUid: Math.max(request.checkpoint.lastUid, boundaryUid),
          highestModSeq,
          complete: true,
          changes,
        });
      } finally {
        if (this.#expungeState.active === collector) {
          delete this.#expungeState.active;
        }
        releaseLock(lock);
      }
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    delete this.#expungeState.active;
    closeWire(this.#wire);
  }

  async #run<T>(
    context: ImapOperationContext,
    operation: () => Promise<T>,
  ): Promise<T> {
    validateOperationContext(context);
    if (this.#closed || !this.#wire.usable) {
      throw imapError("provider-unavailable");
    }
    try {
      return await withinBoundary(operation(), context, this.#wire);
    } catch (error) {
      throw mapWireError(error);
    }
  }

  #lock(
    folder: string,
    context: ImapOperationContext,
  ): Promise<MailboxLockObject> {
    validateFolder(folder);
    return this.#wire.getMailboxLock(folder, {
      readOnly: true,
      description: "memory-cortex-read-only",
      acquireTimeout: context.timeoutMs,
      maxLockHoldTime: context.timeoutMs,
    });
  }

  async #fetchMetadata(
    range: string,
    changedSince: bigint | undefined,
    retainLimit: number,
  ): Promise<MetadataResult> {
    const options: FetchOptions =
      changedSince === undefined ? { uid: true } : { uid: true, changedSince };
    const rows: FetchMessageObject[] = [];
    let overflow = false;
    for await (const row of this.#wire.fetch(range, METADATA_QUERY, options)) {
      if (rows.length < retainLimit) rows.push(row);
      else overflow = true;
    }
    return { rows, overflow };
  }

  #message(
    row: FetchMessageObject,
    folder: string,
    uidValidity: string,
    context: ImapOperationContext,
  ): ImapMessage {
    const uid = metadataUid(row);
    const modSeq = metadataModSeq(row).toString();
    const flags = metadataFlags(row);
    const internalDate = metadataDate(row.internalDate);
    if (row.envelope === undefined || row.bodyStructure === undefined) {
      throw imapError("response-invalid", false);
    }
    const headers = envelopeHeaders(row.envelope, internalDate);
    const mime = this.#mimePart(
      row.bodyStructure,
      folder,
      uidValidity,
      uid,
      context,
      0,
      { count: 0 },
    );
    return Object.freeze({
      uid,
      modSeq,
      flags,
      internalDate,
      headers,
      mime,
    });
  }

  #mimePart(
    structure: MessageStructureObject,
    folder: string,
    uidValidity: string,
    uid: number,
    context: ImapOperationContext,
    depth: number,
    count: { count: number },
  ): ImapMimePart {
    if (depth > IMAP_MAX_MIME_DEPTH) {
      throw imapError("response-too-large", false);
    }
    count.count += 1;
    if (count.count > IMAP_MAX_MIME_PARTS) {
      throw imapError("response-too-large", false);
    }
    const mimeType = boundedMimeType(structure.type);
    const disposition = optionalMimeString(structure.disposition, 128);
    const filename = optionalMimeString(
      mimeParameter(structure.dispositionParameters, "filename") ??
        mimeParameter(structure.parameters, "name"),
      998,
    );
    const attachment =
      disposition?.toLowerCase().split(";", 1)[0]?.trim() === "attachment" ||
      filename !== undefined;

    if (mimeType.startsWith("multipart/")) {
      if (attachment) {
        return Object.freeze({
          mimeType,
          ...(disposition === undefined ? {} : { disposition }),
          ...(filename === undefined ? {} : { filename }),
        });
      }
      if (
        !Array.isArray(structure.childNodes) ||
        structure.childNodes.length < 1 ||
        structure.childNodes.length > IMAP_MAX_MIME_PARTS
      ) {
        throw imapError("response-invalid", false);
      }
      const parts = structure.childNodes.map((child) =>
        this.#mimePart(
          child,
          folder,
          uidValidity,
          uid,
          context,
          depth + 1,
          count,
        ),
      );
      Object.freeze(parts);
      return Object.freeze({
        mimeType,
        ...(disposition === undefined ? {} : { disposition }),
        parts,
      });
    }

    if (attachment || (mimeType !== "text/plain" && mimeType !== "text/html")) {
      return Object.freeze({
        mimeType,
        ...(disposition === undefined ? {} : { disposition }),
        ...(filename === undefined ? {} : { filename }),
      });
    }
    const part = optionalMimeString(structure.part, 128);
    if (part === undefined || !/^[1-9][0-9]*(?:\.[1-9][0-9]*)*$/u.test(part)) {
      throw imapError("response-invalid", false);
    }
    const streamState: BodyStreamState = { cancelled: false };
    const content = this.#bodyContent(
      streamState,
      folder,
      uidValidity,
      uid,
      part,
      mimeType,
      context,
    );
    return Object.freeze({
      mimeType,
      charset: "utf-8",
      ...(disposition === undefined ? {} : { disposition }),
      content,
      cancelContent() {
        streamState.cancelled = true;
        try {
          streamState.stream?.destroy();
        } catch {
          // Best effort. A fixed connector error is raised by the consumer.
        }
      },
    });
  }

  #bodyContent(
    state: BodyStreamState,
    folder: string,
    uidValidity: string,
    uid: number,
    part: string,
    mimeType: "text/html" | "text/plain",
    context: ImapOperationContext,
  ): AsyncIterable<Uint8Array> {
    return Object.freeze({
      [Symbol.asyncIterator]: () =>
        this.#streamBody(
          state,
          folder,
          uidValidity,
          uid,
          part,
          mimeType,
          context,
        )[Symbol.asyncIterator](),
    });
  }

  async *#streamBody(
    state: BodyStreamState,
    folder: string,
    uidValidity: string,
    uid: number,
    part: string,
    mimeType: "text/html" | "text/plain",
    context: ImapOperationContext,
  ): AsyncIterable<Uint8Array> {
    if (state.cancelled) return;
    const deadline = Date.now() + context.timeoutMs;
    let lock: MailboxLockObject | undefined;
    let stream: ClosableByteStream | undefined;
    try {
      lock = await withinBoundary(
        this.#lock(folder, context),
        remainingContext(context, deadline),
        this.#wire,
      );
      assertUidValidity(selectedMailbox(this.#wire, folder), uidValidity);
      const download = await withinBoundary(
        this.#wire.download(uid, part, {
          uid: true,
          maxBytes: BODY_DOWNLOAD_BYTES,
          chunkSize: BODY_DOWNLOAD_CHUNK_BYTES,
        }),
        remainingContext(context, deadline),
        this.#wire,
      );
      validateDownload(download, mimeType);
      stream = download.content as unknown as ClosableByteStream;
      state.stream = stream;
      let bytes = 0;
      const iterator = stream[Symbol.asyncIterator]();
      try {
        for (;;) {
          if (state.cancelled) return;
          const result = await withinBoundary(
            iterator.next(),
            remainingContext(context, deadline),
            this.#wire,
          );
          if (result.done) break;
          if (!(result.value instanceof Uint8Array)) {
            throw imapError("response-invalid", false);
          }
          bytes += result.value.byteLength;
          if (bytes > IMAP_MAX_BODY_BYTES) {
            throw imapError("response-too-large", false);
          }
          yield result.value;
        }
      } finally {
        try {
          await iterator.return?.();
        } catch {
          // Cleanup never replaces the fixed outward error.
        }
      }
    } catch (error) {
      throw mapWireError(error);
    } finally {
      delete state.stream;
      try {
        if (stream !== undefined && stream.destroyed !== true) stream.destroy();
      } catch {
        // Cleanup never replaces the fixed outward error.
      }
      if (lock !== undefined) releaseLock(lock);
    }
  }
}

function imapFlowOptions(
  request: ImapConnectRequest,
  expungeHandler: (event: ExpungeEvent) => void,
): ImapFlowOptions {
  const auth =
    request.credential.kind === "oauth2"
      ? { user: request.account, accessToken: request.credential.value }
      : { user: request.account, pass: request.credential.value };
  return {
    host: request.host,
    port: request.port,
    secure: true,
    doSTARTTLS: false,
    servername: request.host,
    tls: {
      minVersion: "TLSv1.2",
      rejectUnauthorized: true,
      servername: request.host,
    },
    auth,
    logger: false,
    logRaw: false,
    emitLogs: false,
    qresync: true,
    disableAutoIdle: true,
    connectionTimeout: request.timeoutMs,
    greetingTimeout: request.timeoutMs,
    socketTimeout: request.timeoutMs,
    maxLockHoldTime: request.timeoutMs,
    maxLineLength: MAX_IMAP_LINE_BYTES,
    maxLiteralSize: MAX_IMAP_LITERAL_BYTES,
    expungeHandler,
  };
}

function validateConnectRequest(request: ImapConnectRequest): void {
  if (
    !isRecord(request) ||
    typeof request.host !== "string" ||
    request.host.length < 1 ||
    typeof request.account !== "string" ||
    request.account.length < 1 ||
    !Number.isSafeInteger(request.port) ||
    request.port < 1 ||
    request.port > 65_535 ||
    !isRecord(request.credential) ||
    (request.credential.kind !== "password" &&
      request.credential.kind !== "app-password" &&
      request.credential.kind !== "oauth2") ||
    typeof request.credential.value !== "string" ||
    request.credential.value.length < 8 ||
    request.credential.value.length > 16_384 ||
    !isRecord(request.tls) ||
    request.tls.mode !== "implicit-tls" ||
    request.tls.allowStartTls !== false ||
    request.tls.rejectUnauthorized !== true ||
    request.tls.serverName !== request.host ||
    request.tls.minimumVersion !== "TLSv1.2"
  ) {
    throw imapError("configuration-invalid", false);
  }
  validateOperationContext(request);
}

function validateOperationContext(context: ImapOperationContext): void {
  if (
    !isRecord(context) ||
    !Number.isSafeInteger(context.timeoutMs) ||
    context.timeoutMs < 1 ||
    context.timeoutMs > 300_000 ||
    !isRecord(context.cancellation) ||
    typeof context.cancellation.wait !== "function"
  ) {
    throw imapError("configuration-invalid", false);
  }
  if (isCancelled(context.cancellation)) {
    throw imapError("provider-unavailable", false);
  }
}

function validateInitialRequest(request: ImapInitialPageRequest): void {
  validateFolder(request.folder);
  parseUidValidity(request.uidValidity);
  if (
    !Number.isSafeInteger(request.afterUid) ||
    request.afterUid < 0 ||
    request.afterUid > MAX_UINT32 ||
    !Number.isSafeInteger(request.beforeUid) ||
    request.beforeUid < 1 ||
    request.beforeUid > MAX_UID_NEXT ||
    request.afterUid >= request.beforeUid ||
    !Number.isSafeInteger(request.maxMessages) ||
    request.maxMessages < 1 ||
    request.maxMessages > 1_000
  ) {
    throw imapError("configuration-invalid", false);
  }
  validateFetchPolicy(request.fetchPolicy);
}

function validateIncrementalRequest(request: ImapIncrementalPageRequest): void {
  validateFolder(request.folder);
  if (
    !isRecord(request.checkpoint) ||
    !Number.isSafeInteger(request.checkpoint.uidNext) ||
    request.checkpoint.uidNext < 1 ||
    request.checkpoint.uidNext > MAX_UID_NEXT ||
    !Number.isSafeInteger(request.checkpoint.lastUid) ||
    request.checkpoint.lastUid < 0 ||
    request.checkpoint.lastUid >= request.checkpoint.uidNext ||
    !Number.isSafeInteger(request.maxChanges) ||
    request.maxChanges < 1 ||
    request.maxChanges > 1_000
  ) {
    throw imapError("configuration-invalid", false);
  }
  parseUidValidity(request.checkpoint.uidValidity);
  parseModSeq(request.checkpoint.highestModSeq);
  validateFetchPolicy(request.fetchPolicy);
}

function validateFetchPolicy(value: unknown): void {
  if (
    !isRecord(value) ||
    value["peek"] !== true ||
    value["bodyParts"] !== "inline-text-only" ||
    value["includeAttachments"] !== false ||
    value["includeHeaders"] !== true ||
    value["includeFlags"] !== true ||
    value["includeModSeq"] !== true
  ) {
    throw imapError("configuration-invalid", false);
  }
}

function validateFolder(folder: string): void {
  if (
    typeof folder !== "string" ||
    folder.length < 1 ||
    folder.length > 512 ||
    folder.trim() !== folder ||
    hasControl(folder)
  ) {
    throw imapError("configuration-invalid", false);
  }
}

function selectedMailbox(
  wire: ImapFlowWireClient,
  folder: string,
): MailboxObject {
  const mailbox = wire.mailbox;
  if (
    mailbox === false ||
    mailbox.path !== folder ||
    mailbox.readOnly !== true ||
    mailbox.noModseq === true
  ) {
    throw imapError("permission-denied", false);
  }
  return mailbox;
}

function folderSnapshot(mailbox: MailboxObject): ImapFolderSnapshot {
  const uidValidity = mailbox.uidValidity;
  const uidNext = mailbox.uidNext;
  const highestModseq = mailbox.highestModseq;
  if (
    typeof uidValidity !== "bigint" ||
    uidValidity < 1n ||
    uidValidity > BigInt(MAX_UINT32) ||
    !Number.isSafeInteger(uidNext) ||
    uidNext < 1 ||
    uidNext > MAX_UID_NEXT ||
    typeof highestModseq !== "bigint" ||
    highestModseq < 0n
  ) {
    throw imapError("response-invalid", false);
  }
  return Object.freeze({
    uidValidity: uidValidity.toString(),
    uidNext,
    highestModSeq: highestModseq.toString(),
  });
}

function assertUidValidity(mailbox: MailboxObject, expected: string): void {
  if (mailbox.uidValidity.toString() !== expected) {
    throw imapError("cursor-expired", false);
  }
}

function sortedUniqueRows(
  rows: readonly FetchMessageObject[],
  minimum: number,
  maximum: number,
): FetchMessageObject[] {
  const byUid = new Map<number, FetchMessageObject>();
  mergeRows(byUid, rows, minimum, maximum);
  return [...byUid.values()].sort((left, right) => left.uid - right.uid);
}

function mergeRows(
  target: Map<number, FetchMessageObject>,
  rows: readonly FetchMessageObject[],
  minimum: number,
  maximum: number,
): void {
  for (const row of rows) {
    const uid = metadataUid(row);
    metadataModSeq(row);
    if (uid < minimum || uid > maximum) {
      throw imapError("response-invalid", false);
    }
    const current = target.get(uid);
    if (
      current === undefined ||
      metadataModSeq(row) > metadataModSeq(current)
    ) {
      target.set(uid, row);
    }
  }
}

function metadataUid(row: FetchMessageObject): number {
  if (
    !isRecord(row) ||
    !Number.isSafeInteger(row.uid) ||
    row.uid < 1 ||
    row.uid > MAX_UINT32
  ) {
    throw imapError("response-invalid", false);
  }
  return row.uid;
}

function metadataModSeq(row: FetchMessageObject): bigint {
  if (typeof row.modseq !== "bigint" || row.modseq < 0n) {
    throw imapError("response-invalid", false);
  }
  return row.modseq;
}

function metadataFlags(row: FetchMessageObject): readonly string[] {
  if (!(row.flags instanceof Set) || row.flags.size > 64) {
    throw imapError("response-invalid", false);
  }
  const values = [...row.flags];
  for (const value of values) {
    if (
      typeof value !== "string" ||
      value.length < 1 ||
      value.length > 128 ||
      hasWhitespaceOrControl(value)
    ) {
      throw imapError("response-invalid", false);
    }
  }
  values.sort();
  Object.freeze(values);
  return values;
}

function metadataDate(value: Date | string | undefined): string {
  const date = value instanceof Date ? value : new Date(value ?? Number.NaN);
  if (!Number.isFinite(date.getTime())) {
    throw imapError("response-invalid", false);
  }
  return date.toISOString();
}

function envelopeHeaders(
  envelope: MessageEnvelopeObject,
  internalDate: string,
): readonly ImapHeader[] {
  const value: unknown = envelope;
  if (!isRecord(value)) throw imapError("response-invalid", false);
  const headers: ImapHeader[] = [];
  const date = value["date"] instanceof Date ? value["date"] : undefined;
  headers.push({
    name: "Date",
    value:
      date !== undefined && Number.isFinite(date.getTime())
        ? date.toISOString()
        : internalDate,
  });
  pushHeader(headers, "From", addressHeader(value["from"]));
  pushHeader(headers, "To", addressHeader(value["to"]));
  pushHeader(headers, "Cc", addressHeader(value["cc"]));
  pushHeader(headers, "Bcc", addressHeader(value["bcc"]));
  pushHeader(headers, "Subject", optionalHeaderValue(value["subject"], 998));
  for (const header of headers) Object.freeze(header);
  Object.freeze(headers);
  return headers;
}

function addressHeader(addresses: unknown): string | undefined {
  if (addresses === undefined) return undefined;
  if (!Array.isArray(addresses) || addresses.length > 1_000) {
    throw imapError("response-too-large", false);
  }
  const values = addresses.map((address) => {
    if (!isRecord(address)) throw imapError("response-invalid", false);
    const name = optionalHeaderValue(address["name"], 998);
    const mailbox = optionalHeaderValue(address["address"], 320);
    if (mailbox === undefined) throw imapError("response-invalid", false);
    return name === undefined ? mailbox : `${name} <${mailbox}>`;
  });
  const result = values.join(", ");
  if (result.length > 10_000) throw imapError("response-too-large", false);
  return result.length === 0 ? undefined : result;
}

function pushHeader(
  headers: ImapHeader[],
  name: string,
  value: string | undefined,
): void {
  if (value !== undefined && value.length > 0) headers.push({ name, value });
}

function optionalHeaderValue(
  value: unknown,
  maximum: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.length > maximum ||
    hasControl(value)
  ) {
    throw imapError("response-invalid", false);
  }
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized.length === 0 ? undefined : normalized;
}

function boundedMimeType(value: unknown): "text/html" | "text/plain" | string {
  if (
    typeof value !== "string" ||
    value.length < 3 ||
    value.length > 128 ||
    !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u.test(value)
  ) {
    throw imapError("response-invalid", false);
  }
  return value.toLowerCase();
}

function optionalMimeString(
  value: unknown,
  maximum: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > maximum ||
    hasControl(value)
  ) {
    throw imapError("response-invalid", false);
  }
  return value;
}

function mimeParameter(
  parameters: Readonly<Record<string, string>> | undefined,
  expected: string,
): string | undefined {
  if (parameters === undefined) return undefined;
  for (const [key, value] of Object.entries(parameters)) {
    if (key.toLowerCase() === expected) return value;
  }
  return undefined;
}

function validateDownload(
  value: DownloadObject,
  expectedType: "text/html" | "text/plain",
): void {
  const candidate: unknown = value;
  const content = isRecord(candidate) ? candidate["content"] : undefined;
  if (
    !isRecord(candidate) ||
    !isRecord(candidate["meta"]) ||
    typeof candidate["meta"]["contentType"] !== "string" ||
    candidate["meta"]["contentType"].toLowerCase() !== expectedType ||
    candidate["meta"]["filename"] !== undefined ||
    (candidate["meta"]["disposition"] !== undefined &&
      (typeof candidate["meta"]["disposition"] !== "string" ||
        candidate["meta"]["disposition"].toLowerCase() !== "inline")) ||
    !isClosableByteStream(content)
  ) {
    try {
      if (isClosableByteStream(content)) content.destroy();
    } catch {
      // Cleanup never replaces the fixed outward error.
    }
    throw imapError("response-invalid", false);
  }
}

function captureExpunge(state: ExpungeState, event: ExpungeEvent): void {
  const collector = state.active;
  if (collector === undefined || event.vanished !== true) return;
  if (
    event.path !== collector.folder ||
    !Number.isSafeInteger(event.uid) ||
    (event.uid as number) < 1 ||
    (event.uid as number) > MAX_UINT32 ||
    (event.earlier !== undefined && typeof event.earlier !== "boolean")
  ) {
    collector.invalid = true;
    return;
  }
  const uid = event.uid as number;
  if (
    !collector.values.has(uid) &&
    collector.values.size >= collector.maximum
  ) {
    collector.overflow = true;
    return;
  }
  collector.values.set(
    uid,
    collector.values.get(uid) === true || event.earlier === true,
  );
}

function maximumModSeq(first: string, ...values: readonly string[]): string {
  let maximum = parseModSeq(first);
  for (const value of values) {
    const parsed = parseModSeq(value);
    if (parsed > maximum) maximum = parsed;
  }
  return maximum.toString();
}

function parseUidValidity(value: string): bigint {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,9}$/u.test(value)) {
    throw imapError("response-invalid", false);
  }
  const parsed = BigInt(value);
  if (parsed > BigInt(MAX_UINT32)) {
    throw imapError("response-invalid", false);
  }
  return parsed;
}

function parseModSeq(value: string): bigint {
  if (typeof value !== "string" || !/^[0-9]{1,32}$/u.test(value)) {
    throw imapError("response-invalid", false);
  }
  return BigInt(value);
}

async function withinBoundary<T>(
  operation: Promise<T>,
  context: {
    readonly timeoutMs: number;
    readonly cancellation: ImapCancellationSignal;
  },
  wire: ImapFlowWireClient,
): Promise<T> {
  if (isCancelled(context.cancellation)) {
    closeWire(wire);
    throw imapError("provider-unavailable", false);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<BoundaryResult<T>>((resolve) => {
    timer = setTimeout(() => resolve({ type: "timeout" }), context.timeoutMs);
  });
  const cancelled = Promise.resolve()
    .then(() => context.cancellation.wait())
    .then<BoundaryResult<T>, BoundaryResult<T>>(
      () => ({ type: "cancelled" }),
      () => ({ type: "cancelled" }),
    );
  const result = await Promise.race<BoundaryResult<T>>([
    operation.then<BoundaryResult<T>, BoundaryResult<T>>(
      (value) => ({ type: "value", value }),
      (error: unknown) => ({ type: "error", error }),
    ),
    timeout,
    cancelled,
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (result.type === "value") return result.value;
  if (result.type === "error") throw result.error;
  closeWire(wire);
  throw imapError("provider-unavailable", result.type === "timeout");
}

function remainingContext(
  context: ImapOperationContext,
  deadline: number,
): ImapOperationContext {
  const timeoutMs = Math.max(1, deadline - Date.now());
  return { timeoutMs, cancellation: context.cancellation };
}

function isCancelled(signal: ImapCancellationSignal): boolean {
  try {
    return signal.cancelled === true;
  } catch {
    return true;
  }
}

function mapWireError(error: unknown): ImapConnectorError {
  if (error instanceof ImapConnectorError) return error;
  if (!isRecord(error)) return imapError("provider-unavailable");
  if (error["authenticationFailed"] === true) {
    return imapError("authentication-failed", false);
  }
  const code = safeErrorToken(error["code"]);
  const serverCode = safeErrorToken(error["serverResponseCode"]);
  const status = safeErrorToken(error["responseStatus"]);
  if (
    code === "EAUTH" ||
    code === "AUTHENTICATIONFAILED" ||
    serverCode === "AUTHENTICATIONFAILED"
  ) {
    return imapError("authentication-failed", false);
  }
  if (code === "ETHROTTLE" || serverCode === "RATE" || serverCode === "LIMIT") {
    const retryAfterMs = boundedRetryAfter(error["throttleReset"]);
    return imapError("throttled", true, retryAfterMs);
  }
  if (
    code === "MAXLINELENGTHEXCEEDED" ||
    code === "MAXLITERALSIZEEXCEEDED" ||
    code === "ETOOBIG"
  ) {
    return imapError("response-too-large", false);
  }
  if (code === "INVALIDRESPONSE") {
    return imapError("response-invalid", false);
  }
  if (
    error["mailboxMissing"] === true ||
    serverCode === "NOPERM" ||
    serverCode === "CANNOT" ||
    status === "BAD"
  ) {
    return imapError("permission-denied", false);
  }
  return imapError("provider-unavailable");
}

function safeErrorToken(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 64) return undefined;
  return /^[A-Za-z0-9_-]+$/u.test(value) ? value.toUpperCase() : undefined;
}

function boundedRetryAfter(value: unknown): number | undefined {
  if (!Number.isFinite(value) || (value as number) <= 0) return undefined;
  return Math.min(IMAP_MAX_RETRY_AFTER_MS, Math.ceil(value as number));
}

function closeWire(wire: ImapFlowWireClient): void {
  try {
    wire.close();
  } catch {
    // Cleanup never replaces the fixed outward error.
  }
}

function releaseLock(lock: MailboxLockObject): void {
  try {
    lock.release();
  } catch {
    // Cleanup never replaces the fixed outward error.
  }
}

function isCapability(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    /^[A-Za-z0-9=._-]+$/u.test(value)
  );
}

function isClosableByteStream(value: unknown): value is ClosableByteStream {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] ===
      "function" &&
    typeof (value as { destroy?: unknown }).destroy === "function"
  );
}

function hasControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasWhitespaceOrControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
