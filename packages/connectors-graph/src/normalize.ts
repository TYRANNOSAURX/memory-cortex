import type {
  ConnectorHasher as Hasher,
  ConnectorJsonValue as JsonValue,
  SourceEvent,
} from "@memory-cortex/connector-sdk";

import { graphError } from "./errors.js";
import type { NormalizedGraphConfig } from "./config.js";

export interface GraphDeltaPage {
  readonly value: readonly SourceEvent[];
  readonly nextLink?: string;
  readonly deltaLink?: string;
}

type GraphLinkPolicy =
  "$deltatoken" | "$skiptoken" | "continuation" | "initial-or-continuation";

export async function parseDeltaPage(
  value: unknown,
  config: NormalizedGraphConfig,
  currentUrl: string,
  hasher: Hasher,
): Promise<GraphDeltaPage> {
  if (!isRecord(value) || !Array.isArray(value["value"])) {
    throw graphError("response-invalid", false);
  }
  if (value["value"].length > config.maxItemsPerPage) {
    throw graphError("response-too-large", false);
  }
  const next = value["@odata.nextLink"];
  const delta = value["@odata.deltaLink"];
  if (
    (typeof next === "string") === (typeof delta === "string") ||
    (next !== undefined && typeof next !== "string") ||
    (delta !== undefined && typeof delta !== "string")
  ) {
    throw graphError("response-invalid", false);
  }
  const cursorLink = validateGraphLink(
    typeof next === "string" ? next : (delta as string),
    config,
    typeof next === "string" ? "$skiptoken" : "$deltatoken",
  );
  const events = await Promise.all(
    value["value"].map((item, index) =>
      normalizeDeltaItem(item, config, currentUrl, index, hasher),
    ),
  );
  return Object.freeze({
    value: events,
    ...(typeof next === "string"
      ? { nextLink: cursorLink }
      : { deltaLink: cursorLink }),
  });
}

export async function normalizeDeltaItem(
  value: unknown,
  config: NormalizedGraphConfig,
  currentUrl: string,
  index: number,
  hasher: Hasher,
): Promise<SourceEvent> {
  if (!isRecord(value) || !boundedString(value["id"], 1, 512)) {
    throw graphError("response-invalid", false);
  }
  const id = value["id"];
  if (value["@removed"] !== undefined) {
    const removed = value["@removed"];
    if (!isRecord(removed) || removed["reason"] !== "deleted") {
      throw graphError("response-invalid", false);
    }
    const revision = await hasher.digestJson(
      {
        domain: "memory-cortex:microsoft-graph:removed-revision:v1",
        connectorInstanceId: config.connectorInstanceId,
        requestUrl: currentUrl,
        externalId: id,
        ordinal: index,
      },
      "sha-256",
    );
    return {
      type: "delete",
      external_id: id,
      revision: `removed:${revision}`,
    };
  }

  if (!boundedString(value["changeKey"], 1, 512)) {
    throw graphError("response-invalid", false);
  }
  const timestamp = messageTimestamp(value);
  const body = normalizeBody(value["body"], config.maxBodyChars);
  const author = emailAddress(value["from"]);
  const recipients = [
    ...recipientAddresses(value["toRecipients"]),
    ...recipientAddresses(value["ccRecipients"]),
    ...recipientAddresses(value["bccRecipients"]),
  ];
  const subject = optionalBoundedString(value["subject"], 998);
  const metadata: Record<string, JsonValue> = {
    graphCloud: config.cloud,
    mailbox: config.mailboxKey,
    folderId: config.folderId,
    ...(optionalBoundedString(value["parentFolderId"], 512) === undefined
      ? {}
      : { parentFolderId: value["parentFolderId"] as string }),
    ...(optionalBoundedString(value["internetMessageId"], 998) === undefined
      ? {}
      : { internetMessageId: value["internetMessageId"] as string }),
    ...(optionalBoundedString(value["conversationId"], 512) === undefined
      ? {}
      : { conversationId: value["conversationId"] as string }),
  };
  return {
    type: "upsert",
    revision: value["changeKey"],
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
  };
}

export function validateGraphLink(
  value: string,
  config: NormalizedGraphConfig,
  policy: GraphLinkPolicy = "initial-or-continuation",
): string {
  if (value.length === 0 || value.length > 8_192) {
    throw graphError("hostile-link", false);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw graphError("hostile-link", false);
  }
  if (
    url.origin !== config.origin ||
    url.protocol !== "https:" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.port.length > 0 ||
    url.hash.length > 0 ||
    !matchesConfiguredRoute(url.pathname, config) ||
    !hasAllowedQuery(url, config, policy)
  ) {
    throw graphError("hostile-link", false);
  }
  return url.toString();
}

const CONTINUATION_TOKEN_KEYS = ["$deltatoken", "$skiptoken"] as const;
const FIXED_QUERY_KEYS = ["$select", "$top"] as const;
const ALLOWED_QUERY_KEYS = new Set<string>([
  ...CONTINUATION_TOKEN_KEYS,
  ...FIXED_QUERY_KEYS,
]);

function hasAllowedQuery(
  url: URL,
  config: NormalizedGraphConfig,
  policy: GraphLinkPolicy,
): boolean {
  const keys: string[] = [];
  url.searchParams.forEach((_value, key) => keys.push(key));
  if (
    keys.length === 0 ||
    keys.some(
      (key) =>
        !ALLOWED_QUERY_KEYS.has(key) ||
        url.searchParams.getAll(key).length !== 1,
    )
  ) {
    return false;
  }

  const initial = new URL(config.initialUrl).searchParams;
  for (const key of FIXED_QUERY_KEYS) {
    const value = url.searchParams.get(key);
    if (value !== null && value !== initial.get(key)) return false;
  }

  const tokenKeys = CONTINUATION_TOKEN_KEYS.filter((key) =>
    url.searchParams.has(key),
  );
  if (tokenKeys.length === 0) {
    return (
      policy === "initial-or-continuation" &&
      keys.length === FIXED_QUERY_KEYS.length &&
      FIXED_QUERY_KEYS.every(
        (key) => url.searchParams.get(key) === initial.get(key),
      )
    );
  }
  const tokenKey = tokenKeys[0];
  if (
    tokenKeys.length !== 1 ||
    tokenKey === undefined ||
    ((policy === "$deltatoken" || policy === "$skiptoken") &&
      tokenKey !== policy)
  ) {
    return false;
  }
  const token = url.searchParams.get(tokenKey);
  return token !== null && token.length > 0 && token.length <= 8_192;
}

function matchesConfiguredRoute(
  path: string,
  config: NormalizedGraphConfig,
): boolean {
  const prefix = `/v1.0/${config.mailboxPath}/`;
  const suffix = "/messages/delta";
  if (!path.startsWith(prefix) || !path.endsWith(suffix)) return false;
  const folderRoute = path.slice(prefix.length, -suffix.length);
  const slash = folderRoute.indexOf("/");
  if (slash >= 0) {
    if (folderRoute.slice(0, slash).toLowerCase() !== "mailfolders") {
      return false;
    }
    return decodedEquals(folderRoute.slice(slash + 1), config.folderId);
  }

  const opening = folderRoute.indexOf("(");
  if (
    opening <= 0 ||
    folderRoute.slice(0, opening).toLowerCase() !== "mailfolders" ||
    !folderRoute.endsWith(")")
  ) {
    return false;
  }
  const literal = folderRoute.slice(opening + 1, -1);
  if (!literal.startsWith("'") || !literal.endsWith("'")) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(literal.slice(1, -1));
  } catch {
    return false;
  }
  return decodeOdataString(decoded) === config.folderId;
}

function decodedEquals(value: string, expected: string): boolean {
  try {
    return decodeURIComponent(value) === expected;
  } catch {
    return false;
  }
}

function decodeOdataString(value: string): string | null {
  let output = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character !== "'") {
      output += character;
      continue;
    }
    if (value[index + 1] !== "'") return null;
    output += "'";
    index += 1;
  }
  return output;
}

function normalizeBody(value: unknown, maximum: number): string {
  if (
    !isRecord(value) ||
    !boundedString(value["contentType"], 1, 16) ||
    typeof value["content"] !== "string"
  ) {
    throw graphError("response-invalid", false);
  }
  if (value["content"].length > maximum) {
    throw graphError("response-too-large", false);
  }
  const type = value["contentType"].toLowerCase();
  if (type === "text") return normalizePlainText(value["content"]);
  if (type !== "html") throw graphError("response-invalid", false);
  return normalizeHtmlText(value["content"]);
}

function normalizePlainText(value: string): string {
  return stripUnsafeControls(value.replace(/\r\n?/gu, "\n"))
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{4,}/gu, "\n\n\n")
    .trim();
}

function stripUnsafeControls(value: string): string {
  let output = "";
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (
      codePoint === 0x09 ||
      codePoint === 0x0a ||
      (codePoint >= 0x20 && codePoint !== 0x7f)
    ) {
      output += character;
    }
  }
  return output;
}

function normalizeHtmlText(value: string): string {
  const withoutActiveContent = value
    .replace(
      /<(?:script|style|template|svg)\b[^>]*>[\s\S]*?<\/(?:script|style|template|svg)\s*>/giu,
      " ",
    )
    .replace(/<!--[\s\S]*?-->/gu, " ");
  const withBreaks = withoutActiveContent
    .replace(/<(?:br|hr)\s*\/?>/giu, "\n")
    .replace(
      /<\/(?:address|article|blockquote|div|h[1-6]|li|p|pre|section|table|tr)>/giu,
      "\n",
    );
  const withoutTags = withBreaks.replace(/<[^>]{0,2048}>/gu, " ");
  return normalizePlainText(decodeHtmlEntities(withoutTags));
}

function decodeHtmlEntities(value: string): string {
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
      const codePoint =
        decimal === undefined
          ? Number.parseInt(hexadecimal ?? "", 16)
          : Number.parseInt(decimal, 10);
      if (
        !Number.isSafeInteger(codePoint) ||
        codePoint <= 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return "�";
      }
      return String.fromCodePoint(codePoint);
    },
  );
}

function messageTimestamp(value: Readonly<Record<string, unknown>>): string {
  for (const key of [
    "receivedDateTime",
    "sentDateTime",
    "lastModifiedDateTime",
    "createdDateTime",
  ]) {
    const candidate = value[key];
    if (typeof candidate !== "string" || candidate.length > 64) continue;
    const milliseconds = Date.parse(candidate);
    if (Number.isFinite(milliseconds))
      return new Date(milliseconds).toISOString();
  }
  throw graphError("response-invalid", false);
}

function emailAddress(value: unknown): string | undefined {
  if (!isRecord(value) || !isRecord(value["emailAddress"])) return undefined;
  return optionalBoundedString(value["emailAddress"]["address"], 320);
}

function recipientAddresses(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 500) {
    throw graphError("response-invalid", false);
  }
  const output: string[] = [];
  for (const item of value) {
    const address = emailAddress(item);
    if (address !== undefined) output.push(address);
  }
  return output;
}

function optionalBoundedString(
  value: unknown,
  maximum: number,
): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (!boundedString(value, 1, maximum)) {
    throw graphError("response-invalid", false);
  }
  return value;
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
