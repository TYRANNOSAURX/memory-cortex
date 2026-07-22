import type {
  ConnectorJsonValue as JsonValue,
  SourceDoc,
} from "@memory-cortex/connector-sdk";

import type { NormalizedJmapConfig } from "./config.js";
import { isJmapId } from "./config.js";
import { jmapError } from "./errors.js";

export type NormalizedJmapEmail =
  | {
      readonly kind: "in-mailbox";
      readonly externalId: string;
      readonly document: SourceDoc;
    }
  | {
      readonly kind: "outside-mailbox";
      readonly externalId: string;
    };

export function normalizeJmapEmail(
  value: Readonly<Record<string, unknown>>,
  config: NormalizedJmapConfig,
): NormalizedJmapEmail {
  const id = value["id"];
  const mailboxIds = trueMap(value["mailboxIds"], config.maxMailboxIds, 512);
  if (!isJmapId(id) || mailboxIds.some((mailboxId) => !isJmapId(mailboxId))) {
    throw jmapError("response-invalid", false);
  }
  if (!mailboxIds.includes(config.mailboxId)) {
    return Object.freeze({ kind: "outside-mailbox" as const, externalId: id });
  }

  const threadId = value["threadId"];
  const receivedAt = timestamp(value["receivedAt"], true);
  const sentAt = optionalTimestamp(value["sentAt"]);
  const subjectValue = value["subject"];
  const previewValue = value["preview"];
  const hasAttachment = value["hasAttachment"];
  if (
    !isJmapId(threadId) ||
    receivedAt === null ||
    (subjectValue !== null && !boundedString(subjectValue, 0, 10_000)) ||
    !boundedString(previewValue, 0, 4_096) ||
    typeof hasAttachment !== "boolean"
  ) {
    throw jmapError("response-invalid", false);
  }

  const keywords = trueMap(value["keywords"], 1_000, 255);
  const from = addressList(value["from"]);
  const recipients = unique([
    ...addressList(value["to"]),
    ...addressList(value["cc"]),
    ...addressList(value["bcc"]),
  ]);
  const text = textBody(value["textBody"], value["bodyValues"], config);
  const metadata: Record<string, JsonValue> = {
    jmapAccountId: config.accountId,
    threadId,
    mailboxIds,
    keywords,
    hasAttachment,
    preview: previewValue,
    textBodyParts: text.partCount,
    bodyTruncated: text.truncated,
    bodyEncodingProblem: text.encodingProblem,
    ...(sentAt === null ? {} : { sentAt }),
  };
  const document: SourceDoc = Object.freeze({
    external_id: id,
    source: config.source,
    timestamp: receivedAt,
    ...(from[0] === undefined ? {} : { author: from[0] }),
    ...(recipients.length === 0 ? {} : { recipients }),
    ...(subjectValue === null ? {} : { subject: subjectValue }),
    body: text.value,
    metadata: Object.freeze(metadata),
  });
  return Object.freeze({
    kind: "in-mailbox" as const,
    externalId: id,
    document,
  });
}

function textBody(
  partsValue: unknown,
  bodyValuesValue: unknown,
  config: NormalizedJmapConfig,
): {
  readonly value: string;
  readonly partCount: number;
  readonly truncated: boolean;
  readonly encodingProblem: boolean;
} {
  if (
    !Array.isArray(partsValue) ||
    partsValue.length > config.maxBodyParts ||
    !isRecord(bodyValuesValue) ||
    Object.keys(bodyValuesValue).length > config.maxBodyParts
  ) {
    throw jmapError("response-too-large", false);
  }
  const values: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  let truncated = false;
  let encodingProblem = false;
  for (const part of partsValue) {
    if (!isRecord(part)) throw jmapError("response-invalid", false);
    const partId = part["partId"];
    const mediaType = part["type"];
    if (!boundedString(mediaType, 1, 255)) {
      throw jmapError("response-invalid", false);
    }
    const baseType = mediaType.split(";", 1)[0]?.trim().toLowerCase();
    // RFC 8621 permits non-text leaves in textBody's MIME selection. They are
    // intentionally ignored: this connector never fetches or emits blobs.
    if (baseType !== "text/plain") continue;
    if (!boundedString(partId, 1, 512) || seen.has(partId)) {
      throw jmapError("response-invalid", false);
    }
    seen.add(partId);
    const bodyValue = bodyValuesValue[partId];
    if (
      !isRecord(bodyValue) ||
      typeof bodyValue["value"] !== "string" ||
      (bodyValue["isEncodingProblem"] !== undefined &&
        typeof bodyValue["isEncodingProblem"] !== "boolean") ||
      (bodyValue["isTruncated"] !== undefined &&
        typeof bodyValue["isTruncated"] !== "boolean")
    ) {
      throw jmapError("response-invalid", false);
    }
    const separator = values.length === 0 ? 0 : 2;
    total += separator + bodyValue["value"].length;
    if (total > config.maxBodyChars) {
      throw jmapError("response-too-large", false);
    }
    values.push(bodyValue["value"]);
    truncated ||= bodyValue["isTruncated"] === true;
    encodingProblem ||= bodyValue["isEncodingProblem"] === true;
  }
  return Object.freeze({
    value: values.join("\n\n"),
    partCount: values.length,
    truncated,
    encodingProblem,
  });
}

function trueMap(
  value: unknown,
  maximumEntries: number,
  maximumKeyLength: number,
): readonly string[] {
  if (!isRecord(value)) throw jmapError("response-invalid", false);
  const keys = Object.keys(value);
  if (
    keys.length > maximumEntries ||
    keys.some((key) => !boundedString(key, 1, maximumKeyLength))
  ) {
    throw jmapError("response-too-large", false);
  }
  if (keys.some((key) => value[key] !== true)) {
    throw jmapError("response-invalid", false);
  }
  return Object.freeze(keys.sort());
}

function addressList(value: unknown): string[] {
  if (value === null) return [];
  if (!Array.isArray(value) || value.length > 1_000) {
    throw jmapError("response-too-large", false);
  }
  return value.map((address) => {
    if (!isRecord(address) || !boundedString(address["email"], 1, 998)) {
      throw jmapError("response-invalid", false);
    }
    const name = address["name"];
    if (name !== null && !boundedString(name, 0, 998)) {
      throw jmapError("response-invalid", false);
    }
    const normalized = address["email"].trim().toLowerCase();
    if (!boundedString(normalized, 1, 998) || /[\r\n\0]/u.test(normalized)) {
      throw jmapError("response-invalid", false);
    }
    return normalized;
  });
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function optionalTimestamp(value: unknown): string | null {
  if (value === null) return null;
  return timestamp(value, false);
}

function timestamp(value: unknown, utcOnly: boolean): string | null {
  if (
    !boundedString(value, 20, 64) ||
    !(utcOnly
      ? /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value)
      : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(
          value,
        ))
  ) {
    return null;
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return null;
  return new Date(milliseconds).toISOString();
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
