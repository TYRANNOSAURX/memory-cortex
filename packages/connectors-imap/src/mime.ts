import {
  SourceConnectorError,
  type ConnectorCancellationSignal,
  type ConnectorJsonValue as JsonValue,
  type SourceEvent,
} from "@memory-cortex/connector-sdk";

import {
  IMAP_MAX_BODY_BYTES,
  IMAP_MAX_BODY_CHARS,
  IMAP_MAX_MIME_DEPTH,
  IMAP_MAX_MIME_PARTS,
  type NormalizedImapConfig,
} from "./config.js";
import { ImapConnectorError, imapError } from "./errors.js";
import type { ImapMessage } from "./types.js";

export interface ImapMessageEnvelope {
  readonly uid: number;
  readonly modSeq: string;
  readonly flags: readonly string[];
}

interface TextState {
  readonly plain: string[];
  readonly html: string[];
  bytes: number;
  characters: number;
  parts: number;
}

export function messageEnvelope(value: unknown): ImapMessageEnvelope {
  if (!isRecord(value)) throw imapError("response-invalid", false);
  const uid = uidNumber(value["uid"]);
  const modSeq = modSequence(value["modSeq"]);
  const rawFlags = value["flags"];
  if (!Array.isArray(rawFlags)) throw imapError("response-invalid", false);
  if (rawFlags.length > 64) throw imapError("response-too-large", false);
  const flags = new Set<string>();
  for (const flag of rawFlags) {
    if (
      typeof flag !== "string" ||
      flag.length < 1 ||
      flag.length > 128 ||
      hasWhitespaceOrControl(flag)
    ) {
      throw imapError("response-invalid", false);
    }
    flags.add(flag);
  }
  const normalized = [...flags].sort();
  Object.freeze(normalized);
  return { uid, modSeq, flags: normalized };
}

export async function normalizeImapMessage(
  message: ImapMessage,
  envelope: ImapMessageEnvelope,
  config: NormalizedImapConfig,
  folder: string,
  uidValidity: string,
  externalId: string,
  revision: string,
  cancellation: ConnectorCancellationSignal,
): Promise<SourceEvent> {
  assertCancellationActive(cancellation);
  if (!isRecord(message)) throw imapError("response-invalid", false);
  const headers = parseHeaders(message.headers);
  const state: TextState = {
    plain: [],
    html: [],
    bytes: 0,
    characters: 0,
    parts: 0,
  };
  await walkPart(message.mime, 0, state, cancellation);
  assertCancellationActive(cancellation);
  const rawBody =
    state.plain.length > 0 ? state.plain.join("\n\n") : state.html.join("\n\n");
  const body = normalizePlainText(rawBody);
  if (body.length > IMAP_MAX_BODY_CHARS) {
    throw imapError("response-too-large", false);
  }
  const timestamp = messageTimestamp(message.internalDate, headers.get("date"));
  const author = firstHeader(headers, "from", 10_000);
  const recipients = ["to", "cc", "bcc"]
    .flatMap((name) => headers.get(name) ?? [])
    .filter((value) => value.length > 0);
  const subject = firstHeader(headers, "subject", 998);
  const metadata: Record<string, JsonValue> = {
    imapFolder: folder,
    imapUid: envelope.uid,
    imapUidValidity: uidValidity,
    imapModSeq: envelope.modSeq,
    flags: [...envelope.flags],
    deletedFlag: envelope.flags.some(
      (flag) => flag.toLowerCase() === "\\deleted",
    ),
  };
  return {
    type: "upsert",
    revision,
    document: {
      external_id: externalId,
      source: config.source,
      timestamp,
      ...(author === undefined ? {} : { author }),
      ...(recipients.length === 0 ? {} : { recipients }),
      ...(subject === undefined ? {} : { subject }),
      body,
      metadata,
    },
  };
}

async function walkPart(
  value: unknown,
  depth: number,
  state: TextState,
  cancellation: ConnectorCancellationSignal,
): Promise<void> {
  assertCancellationActive(cancellation);
  if (!isRecord(value)) throw imapError("response-invalid", false);
  if (depth > IMAP_MAX_MIME_DEPTH) {
    throw imapError("response-too-large", false);
  }
  state.parts += 1;
  if (state.parts > IMAP_MAX_MIME_PARTS) {
    throw imapError("response-too-large", false);
  }
  const mimeType = boundedString(value["mimeType"], 1, 128)?.toLowerCase();
  if (
    mimeType === undefined ||
    !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(mimeType)
  ) {
    throw imapError("response-invalid", false);
  }
  const disposition = optionalBoundedString(value["disposition"], 128);
  const filename = optionalBoundedString(value["filename"], 998);
  const parts = value["parts"];
  if (parts !== undefined && !Array.isArray(parts)) {
    throw imapError("response-invalid", false);
  }
  if (Array.isArray(parts) && parts.length > IMAP_MAX_MIME_PARTS) {
    throw imapError("response-too-large", false);
  }
  const content = value["content"];
  const attachment =
    (disposition?.toLowerCase().split(";", 1)[0]?.trim() ?? "") ===
      "attachment" ||
    /(?:^|;)\s*filename\s*=/iu.test(disposition ?? "") ||
    (filename?.length ?? 0) > 0;
  const normalizedType = mimeType;
  const text =
    normalizedType === "text/plain" || normalizedType === "text/html";
  if (attachment) {
    if (content !== undefined || (parts?.length ?? 0) > 0) {
      cancelMimeTree(value);
      throw imapError("response-invalid", false);
    }
    return;
  }
  if (normalizedType.startsWith("multipart/")) {
    if (content !== undefined) {
      cancelMimeTree(value);
      throw imapError("response-invalid", false);
    }
    for (const part of parts ?? []) {
      await walkPart(part, depth + 1, state, cancellation);
    }
    return;
  }
  if ((parts?.length ?? 0) > 0) {
    cancelMimeTree(value);
    throw imapError("response-invalid", false);
  }
  if (!text) {
    if (content !== undefined) {
      cancelPart(value);
      throw imapError("response-invalid", false);
    }
    return;
  }
  if (content === undefined) return;
  if (!isAsyncBytes(content)) {
    cancelPart(value);
    throw imapError("response-invalid", false);
  }
  const charset = optionalBoundedString(value["charset"], 64) ?? "utf-8";
  if (!/^[A-Za-z0-9._-]+$/u.test(charset)) {
    cancelPart(value);
    throw imapError("response-invalid", false);
  }
  const decoded = await readTextPart(
    content,
    charset,
    value,
    state,
    cancellation,
  );
  if (normalizedType === "text/plain") {
    const plain = normalizePlainText(decoded);
    if (plain.length > 0) state.plain.push(plain);
  } else {
    const html = normalizeHtmlText(decoded);
    if (html.length > 0) state.html.push(html);
  }
}

async function readTextPart(
  content: AsyncIterable<Uint8Array>,
  charset: string,
  part: Readonly<Record<string, unknown>>,
  state: TextState,
  cancellation: ConnectorCancellationSignal,
): Promise<string> {
  assertCancellationActive(cancellation);
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset, { fatal: false });
  } catch {
    cancelPart(part);
    throw imapError("response-invalid", false);
  }
  const output: string[] = [];
  let iterator: AsyncIterator<Uint8Array>;
  try {
    iterator = content[Symbol.asyncIterator]();
  } catch {
    cancelPart(part);
    throw imapError("provider-unavailable");
  }
  let exhausted = false;
  let contentCancelled = false;
  let iteratorClosed = false;
  const cancelContentOnce = (): void => {
    if (contentCancelled) return;
    contentCancelled = true;
    cancelPart(part);
  };
  const closeIteratorOnce = (): void => {
    if (iteratorClosed) return;
    iteratorClosed = true;
    closeContentIterator(iterator);
  };
  const cancelAndClose = (): void => {
    cancelContentOnce();
    closeIteratorOnce();
  };
  try {
    for (;;) {
      const current = await awaitCancellationBoundary(
        iterator.next(),
        cancellation,
        cancelAndClose,
      );
      if (current.done === true) {
        exhausted = true;
        break;
      }
      const chunk = current.value;
      if (!(chunk instanceof Uint8Array)) {
        cancelContentOnce();
        throw imapError("response-invalid", false);
      }
      state.bytes += chunk.byteLength;
      if (state.bytes > IMAP_MAX_BODY_BYTES) {
        cancelContentOnce();
        throw imapError("response-too-large", false);
      }
      const text = decoder.decode(chunk, { stream: true });
      state.characters += text.length;
      if (state.characters > IMAP_MAX_BODY_CHARS) {
        cancelContentOnce();
        throw imapError("response-too-large", false);
      }
      output.push(text);
    }
    const tail = decoder.decode();
    state.characters += tail.length;
    if (state.characters > IMAP_MAX_BODY_CHARS) {
      cancelContentOnce();
      throw imapError("response-too-large", false);
    }
    output.push(tail);
    return output.join("");
  } catch (error) {
    cancelAndClose();
    if (error instanceof ImapConnectorError) throw error;
    if (error instanceof SourceConnectorError) {
      throw imapError(error.code, error.retryable, error.retryAfterMs);
    }
    throw imapError("provider-unavailable");
  } finally {
    if (!exhausted) closeIteratorOnce();
  }
}

type CancellationBoundaryResult<T> =
  | { readonly type: "cancelled" }
  | { readonly type: "error"; readonly error: unknown }
  | { readonly type: "value"; readonly value: T };

async function awaitCancellationBoundary<T>(
  operation: Promise<T>,
  cancellation: ConnectorCancellationSignal,
  onCancel: () => void,
): Promise<T> {
  if (cancellation.cancelled) {
    onCancel();
    throw imapError("cancelled", false);
  }
  const result = await Promise.race<CancellationBoundaryResult<T>>([
    operation.then<
      CancellationBoundaryResult<T>,
      CancellationBoundaryResult<T>
    >(
      (value) => ({ type: "value", value }),
      (error: unknown) => ({ type: "error", error }),
    ),
    cancellation
      .wait()
      .then<CancellationBoundaryResult<T>, CancellationBoundaryResult<T>>(
        () => ({ type: "cancelled" }),
        () => ({ type: "cancelled" }),
      ),
  ]);
  if (result.type === "cancelled" || cancellation.cancelled) {
    onCancel();
    throw imapError("cancelled", false);
  }
  if (result.type === "error") throw result.error;
  return result.value;
}

function closeContentIterator(iterator: AsyncIterator<Uint8Array>): void {
  try {
    const close = iterator.return;
    if (typeof close !== "function") return;
    const pending = Reflect.apply(close, iterator, []) as unknown;
    void Promise.resolve(pending).catch(() => undefined);
  } catch {
    // Stream cleanup is best effort and never replaces the fixed outward error.
  }
}

function assertCancellationActive(
  cancellation: ConnectorCancellationSignal,
): void {
  if (cancellation.cancelled) throw imapError("cancelled", false);
}

function parseHeaders(value: unknown): Map<string, string[]> {
  if (!Array.isArray(value)) throw imapError("response-invalid", false);
  if (value.length > 500) throw imapError("response-too-large", false);
  const output = new Map<string, string[]>();
  for (const header of value) {
    if (
      !isRecord(header) ||
      boundedString(header["name"], 1, 128) === undefined ||
      boundedString(header["value"], 0, 10_000) === undefined ||
      !/^[A-Za-z0-9-]+$/u.test(header["name"] as string)
    ) {
      throw imapError("response-invalid", false);
    }
    const name = (header["name"] as string).toLowerCase();
    const values = output.get(name) ?? [];
    values.push(normalizePlainText(header["value"] as string));
    output.set(name, values);
  }
  return output;
}

function messageTimestamp(
  internalDate: unknown,
  dateHeaders: readonly string[] | undefined,
): string {
  for (const value of [internalDate, dateHeaders?.[0]]) {
    if (typeof value !== "string" || value.length > 128) continue;
    const milliseconds = Date.parse(value);
    if (Number.isFinite(milliseconds))
      return new Date(milliseconds).toISOString();
  }
  throw imapError("response-invalid", false);
}

function firstHeader(
  headers: ReadonlyMap<string, string[]>,
  name: string,
  maximum: number,
): string | undefined {
  const value = headers.get(name)?.[0];
  if (value === undefined || value.length === 0) return undefined;
  if (value.length > maximum) throw imapError("response-invalid", false);
  return value;
}

export function uidNumber(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 1 ||
    (value as number) > 4_294_967_295
  ) {
    throw imapError("response-invalid", false);
  }
  return value as number;
}

export function modSequence(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9]{1,32}$/u.test(value)) {
    throw imapError("response-invalid", false);
  }
  return value;
}

export function compareModSeq(left: string, right: string): number {
  const normalizedLeft = left.replace(/^0+(?=[0-9])/u, "");
  const normalizedRight = right.replace(/^0+(?=[0-9])/u, "");
  if (normalizedLeft.length !== normalizedRight.length) {
    return normalizedLeft.length < normalizedRight.length ? -1 : 1;
  }
  return normalizedLeft === normalizedRight
    ? 0
    : normalizedLeft < normalizedRight
      ? -1
      : 1;
}

export function cancelMimeTree(value: unknown): void {
  const pending: { readonly value: unknown; readonly depth: number }[] = [
    { value, depth: 0 },
  ];
  const visited = new WeakSet<object>();
  let partsObserved = 0;
  while (pending.length > 0 && partsObserved < IMAP_MAX_MIME_PARTS) {
    const current = pending.pop();
    if (current === undefined || current.depth > IMAP_MAX_MIME_DEPTH) continue;
    try {
      if (!isRecord(current.value) || visited.has(current.value)) continue;
      visited.add(current.value);
      partsObserved += 1;
      cancelPart(current.value);
      const parts = current.value["parts"];
      if (!Array.isArray(parts) || current.depth === IMAP_MAX_MIME_DEPTH) {
        continue;
      }
      const remaining = IMAP_MAX_MIME_PARTS - partsObserved - pending.length;
      for (
        let index = Math.min(parts.length, remaining) - 1;
        index >= 0;
        index -= 1
      ) {
        pending.push({ value: parts[index], depth: current.depth + 1 });
      }
    } catch {
      // Hostile cleanup metadata cannot replace or amplify the fixed failure.
    }
  }
}

function cancelPart(value: Readonly<Record<string, unknown>>): void {
  try {
    const cancel = value["cancelContent"];
    if (typeof cancel !== "function") return;
    const pending = Reflect.apply(cancel, value, []) as unknown;
    void Promise.resolve(pending).catch(() => undefined);
  } catch {
    // Cancellation is best effort and never replaces the fixed outward error.
  }
}

function isAsyncBytes(value: unknown): value is AsyncIterable<Uint8Array> {
  try {
    return (
      typeof value === "object" &&
      value !== null &&
      typeof (value as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] ===
        "function"
    );
  } catch {
    return false;
  }
}

function optionalBoundedString(
  value: unknown,
  maximum: number,
): string | undefined {
  if (value === undefined) return undefined;
  const result = boundedString(value, 0, maximum);
  if (result === undefined) throw imapError("response-invalid", false);
  return result;
}

function boundedString(
  value: unknown,
  minimum: number,
  maximum: number,
): string | undefined {
  return typeof value === "string" &&
    value.length >= minimum &&
    value.length <= maximum
    ? value
    : undefined;
}

function hasWhitespaceOrControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (/\s/u.test(character) || code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function normalizeHtmlText(value: string): string {
  const withoutActive = value
    .replace(
      /<(?:script|style|template|svg)\b[^>]*>[\s\S]*?<\/(?:script|style|template|svg)\s*>/giu,
      " ",
    )
    .replace(/<!--[\s\S]*?-->/gu, " ");
  const breaks = withoutActive
    .replace(/<(?:br|hr)\s*\/?>/giu, "\n")
    .replace(/<\/(?:div|h[1-6]|li|p|pre|section|table|tr)>/giu, "\n");
  return normalizePlainText(
    decodeEntities(breaks.replace(/<[^>]{0,2048}>/gu, " ")),
  );
}

function decodeEntities(value: string): string {
  return value.replace(
    /&(?:#([0-9]{1,7})|#x([0-9a-f]{1,6})|amp|apos|gt|lt|nbsp|quot);/giu,
    (entity, decimal: string | undefined, hexadecimal: string | undefined) => {
      const lower = entity.toLowerCase();
      if (lower === "&amp;") return "&";
      if (lower === "&apos;") return "'";
      if (lower === "&gt;") return ">";
      if (lower === "&lt;") return "<";
      if (lower === "&nbsp;") return " ";
      if (lower === "&quot;") return '"';
      const codePoint = Number.parseInt(
        decimal ?? hexadecimal ?? "",
        decimal ? 10 : 16,
      );
      return Number.isSafeInteger(codePoint) &&
        codePoint > 0 &&
        codePoint <= 0x10ffff &&
        !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ? String.fromCodePoint(codePoint)
        : "�";
    },
  );
}

function normalizePlainText(value: string): string {
  const output: string[] = [];
  for (const character of value.replace(/\r\n?/gu, "\n")) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (
      codePoint === 0x09 ||
      codePoint === 0x0a ||
      (codePoint >= 0x20 && codePoint !== 0x7f)
    ) {
      output.push(character);
    }
  }
  return output
    .join("")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{4,}/gu, "\n\n\n")
    .trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
