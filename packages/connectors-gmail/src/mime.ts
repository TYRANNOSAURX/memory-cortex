import type {
  ConnectorJsonValue as JsonValue,
  SourceEvent,
} from "@memory-cortex/connector-sdk";

import type { NormalizedGmailConfig } from "./config.js";
import { historyId } from "./config.js";
import { gmailError } from "./errors.js";

interface MimeText {
  readonly plain: string[];
  readonly html: string[];
  decodedBytes: number;
  parts: number;
}

export interface NormalizedGmailMessage {
  readonly event: SourceEvent;
  readonly labelIds: ReadonlySet<string>;
}

export function normalizeGmailMessage(
  value: unknown,
  config: NormalizedGmailConfig,
): NormalizedGmailMessage {
  if (
    !isRecord(value) ||
    !boundedString(value["id"], 1, 512) ||
    !isRecord(value["payload"])
  ) {
    throw gmailError("response-invalid", false);
  }
  const id = value["id"];
  const revision = `history:${historyId(value["historyId"])}`;
  const labelIds = parseLabelIds(value["labelIds"]);
  const headers = parseHeaders(value["payload"]["headers"]);
  const state: MimeText = { plain: [], html: [], decodedBytes: 0, parts: 0 };
  walkPart(value["payload"], 0, state, config);
  const rawBody =
    state.plain.length > 0 ? state.plain.join("\n\n") : state.html.join("\n\n");
  const body = normalizePlainText(rawBody).slice(0, config.maxBodyChars + 1);
  if (body.length > config.maxBodyChars) {
    throw gmailError("response-too-large", false);
  }
  const timestamp = internalTimestamp(
    value["internalDate"],
    headers.get("date"),
  );
  const author = firstHeader(headers, "from", 10_000);
  const recipients = ["to", "cc", "bcc"]
    .flatMap((name) => headers.get(name) ?? [])
    .filter((item) => item.length > 0);
  const subject = firstHeader(headers, "subject", 998);
  const metadata: Record<string, JsonValue> = {
    gmailUser: config.userId,
    gmailLabelId: config.labelId,
    gmailHistoryId: revision.slice("history:".length),
    labelIds: [...labelIds],
    ...(boundedString(value["threadId"], 1, 512)
      ? { threadId: value["threadId"] }
      : {}),
  };
  return {
    event: {
      type: "upsert",
      revision,
      document: {
        external_id: id,
        source: config.source,
        timestamp,
        ...(author === undefined ? {} : { author }),
        ...(recipients.length === 0 ? {} : { recipients }),
        ...(subject === undefined ? {} : { subject }),
        body,
        metadata,
      },
    },
    labelIds,
  };
}

function walkPart(
  value: unknown,
  depth: number,
  state: MimeText,
  config: NormalizedGmailConfig,
): void {
  if (!isRecord(value)) throw gmailError("response-invalid", false);
  if (depth > config.maxMimeDepth) {
    throw gmailError("response-too-large", false);
  }
  state.parts += 1;
  if (state.parts > config.maxMimeParts) {
    throw gmailError("response-too-large", false);
  }
  const mimeType = value["mimeType"];
  if (!boundedString(mimeType, 1, 128)) {
    throw gmailError("response-invalid", false);
  }
  const normalizedType = mimeType.toLowerCase().split(";", 1)[0]?.trim();
  const headers =
    value["headers"] === undefined
      ? new Map<string, string[]>()
      : parseHeaders(value["headers"]);
  const filename = value["filename"];
  if (
    filename !== undefined &&
    (typeof filename !== "string" || filename.length > 998)
  ) {
    throw gmailError("response-invalid", false);
  }
  if (!isRecord(value["body"])) throw gmailError("response-invalid", false);
  const partBody = value["body"];
  const attachmentId = partBody["attachmentId"];
  if (attachmentId !== undefined && !boundedString(attachmentId, 1, 512)) {
    throw gmailError("response-invalid", false);
  }
  const children = value["parts"];
  if (children !== undefined) {
    if (!Array.isArray(children)) throw gmailError("response-invalid", false);
    if (children.length > config.maxMimeParts) {
      throw gmailError("response-too-large", false);
    }
  }
  if (
    attachmentId !== undefined ||
    (filename?.length ?? 0) > 0 ||
    normalizedType === "message/rfc822" ||
    (headers.get("content-disposition") ?? []).some(isAttachmentDisposition)
  ) {
    return;
  }
  if (children !== undefined) {
    for (const child of children) walkPart(child, depth + 1, state, config);
  }

  if (normalizedType !== "text/plain" && normalizedType !== "text/html") {
    return;
  }
  const data = partBody["data"];
  if (data === undefined || data === "") return;
  if (typeof data !== "string") throw gmailError("response-invalid", false);
  const bytes = decodeBase64Url(
    data,
    config.maxDecodedMimeBytes - state.decodedBytes,
  );
  state.decodedBytes += bytes.byteLength;
  if (state.decodedBytes > config.maxDecodedMimeBytes) {
    throw gmailError("response-too-large", false);
  }
  const decoded = new TextDecoder("utf-8").decode(bytes);
  if (decoded.length > config.maxBodyChars) {
    throw gmailError("response-too-large", false);
  }
  if (normalizedType === "text/plain") {
    const plain = normalizePlainText(decoded);
    if (plain.length > 0) state.plain.push(plain);
  } else {
    const html = normalizeHtmlText(decoded);
    if (html.length > 0) state.html.push(html);
  }
}

function isAttachmentDisposition(value: string): boolean {
  return /^attachment(?:\s*;|$)/iu.test(value.trim());
}

function decodeBase64Url(value: string, remaining: number): Uint8Array {
  if (
    value.length === 0 ||
    value.length > 32_000_000 ||
    !/^[A-Za-z0-9_-]+={0,2}$/u.test(value)
  ) {
    throw gmailError("response-invalid", false);
  }
  const unpadded = value.replace(/=+$/u, "");
  const padding = value.length - unpadded.length;
  const remainder = unpadded.length % 4;
  if (
    remainder === 1 ||
    (padding > 0 &&
      !(
        (remainder === 2 && padding === 2) ||
        (remainder === 3 && padding === 1)
      ))
  ) {
    throw gmailError("response-invalid", false);
  }
  const expected = Math.floor((unpadded.length * 6) / 8);
  if (expected > remaining) throw gmailError("response-too-large", false);
  const output = new Uint8Array(expected);
  let accumulator = 0;
  let bits = 0;
  let offset = 0;
  for (const character of unpadded) {
    const code = base64UrlValue(character);
    if (code < 0) throw gmailError("response-invalid", false);
    accumulator = (accumulator << 6) | code;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (offset < output.length)
        output[offset] = (accumulator >>> bits) & 0xff;
      offset += 1;
      accumulator &= (1 << bits) - 1;
    }
  }
  return output;
}

function base64UrlValue(value: string): number {
  const code = value.codePointAt(0) ?? 0;
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 71;
  if (code >= 48 && code <= 57) return code + 4;
  if (value === "-") return 62;
  if (value === "_") return 63;
  return -1;
}

function parseHeaders(value: unknown): Map<string, string[]> {
  if (!Array.isArray(value)) throw gmailError("response-invalid", false);
  if (value.length > 500) throw gmailError("response-too-large", false);
  const output = new Map<string, string[]>();
  for (const item of value) {
    if (
      !isRecord(item) ||
      !boundedString(item["name"], 1, 128) ||
      !boundedString(item["value"], 0, 10_000)
    ) {
      throw gmailError("response-invalid", false);
    }
    const name = item["name"].toLowerCase();
    const values = output.get(name) ?? [];
    values.push(normalizePlainText(item["value"]));
    output.set(name, values);
  }
  return output;
}

function parseLabelIds(value: unknown): ReadonlySet<string> {
  if (!Array.isArray(value)) throw gmailError("response-invalid", false);
  if (value.length > 500) throw gmailError("response-too-large", false);
  const labels = new Set<string>();
  for (const label of value) {
    if (!boundedString(label, 1, 512)) {
      throw gmailError("response-invalid", false);
    }
    labels.add(label);
  }
  return labels;
}

function internalTimestamp(
  value: unknown,
  dateHeaders: string[] | undefined,
): string {
  if (typeof value === "string" && /^[0-9]{1,16}$/u.test(value)) {
    const milliseconds = Number(value);
    if (
      Number.isSafeInteger(milliseconds) &&
      milliseconds >= 0 &&
      milliseconds <= 8_640_000_000_000_000
    ) {
      return new Date(milliseconds).toISOString();
    }
  }
  const date = dateHeaders?.[0];
  if (date !== undefined) {
    const milliseconds = Date.parse(date);
    if (Number.isFinite(milliseconds))
      return new Date(milliseconds).toISOString();
  }
  throw gmailError("response-invalid", false);
}

function firstHeader(
  headers: ReadonlyMap<string, string[]>,
  name: string,
  maximum: number,
): string | undefined {
  const value = headers.get(name)?.[0];
  if (value === undefined || value.length === 0) return undefined;
  if (value.length > maximum) throw gmailError("response-invalid", false);
  return value;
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
  let output = "";
  for (const character of value.replace(/\r\n?/gu, "\n")) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (
      codePoint === 0x09 ||
      codePoint === 0x0a ||
      (codePoint >= 0x20 && codePoint !== 0x7f)
    ) {
      output += character;
    }
  }
  return output
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{4,}/gu, "\n\n\n")
    .trim();
}

function boundedString(
  value: unknown,
  minimum: number,
  maximum: number,
): value is string {
  return (
    typeof value === "string" &&
    value.length >= minimum &&
    value.length <= maximum
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
