import { calDavError } from "./errors.js";

export interface CalDavChangedResource {
  readonly kind: "changed";
  readonly href: string;
  readonly etag: string;
  readonly calendarData: string;
}

export interface CalDavRemovedResource {
  readonly kind: "removed";
  readonly href: string;
}

export type CalDavResourceChange =
  CalDavChangedResource | CalDavRemovedResource;

export interface CalDavMultistatus {
  readonly syncToken: string;
  readonly changes: readonly CalDavResourceChange[];
}

export function parseCalDavMultistatus(
  xml: string,
  collectionUrl: string,
  maxItems: number,
  maxBodyChars: number,
): CalDavMultistatus {
  if (
    xml.length === 0 ||
    /<!DOCTYPE|<!ENTITY/iu.test(xml) ||
    !hasElement(xml, "multistatus")
  ) {
    throw calDavError("response-invalid", false);
  }

  const responseBlocks = extractElements(xml, "response", maxItems + 1);
  if (responseBlocks.length > maxItems) {
    throw calDavError("response-invalid", false);
  }
  const syncTokens = extractTextElements(xml, "sync-token", 4);
  const syncToken = syncTokens.at(-1)?.trim();
  if (
    syncToken === undefined ||
    syncToken.length === 0 ||
    syncToken.length > 4_096 ||
    hasForbiddenControlCharacter(syncToken)
  ) {
    throw calDavError("response-invalid", false);
  }

  const seen = new Set<string>();
  const changes: CalDavResourceChange[] = [];
  for (const block of responseBlocks) {
    const hrefText = extractTextElements(block, "href", 2)[0]?.trim();
    if (hrefText === undefined || hrefText.length === 0) {
      throw calDavError("response-invalid", false);
    }
    const href = normalizeMemberHref(hrefText, collectionUrl);
    if (seen.has(href)) throw calDavError("response-invalid", false);
    seen.add(href);

    const directStatus = directChildStatus(block);
    if (directStatus === 404 || directStatus === 410) {
      changes.push(Object.freeze({ kind: "removed" as const, href }));
      continue;
    }
    if (directStatus === 401) {
      throw calDavError("authentication-failed", false);
    }
    if (directStatus === 403) {
      throw calDavError("permission-denied", false);
    }
    if (directStatus !== undefined && directStatus !== 200) {
      if (directStatus === 507) continue;
      throw calDavError("provider-unavailable");
    }

    const propstats = extractElements(block, "propstat", 16);
    const successful = propstats.find((propstat) => {
      const status = extractTextElements(propstat, "status", 2)[0];
      return status === undefined ? false : parseStatus(status) === 200;
    });
    if (successful === undefined) {
      const statuses = propstats
        .map((propstat) => extractTextElements(propstat, "status", 2)[0])
        .filter((value): value is string => value !== undefined)
        .map(parseStatus);
      if (statuses.includes(401)) {
        throw calDavError("authentication-failed", false);
      }
      if (statuses.includes(403)) {
        throw calDavError("permission-denied", false);
      }
      throw calDavError("response-invalid", false);
    }
    const etag = extractTextElements(successful, "getetag", 2)[0]?.trim();
    const calendarData = extractTextElements(
      successful,
      "calendar-data",
      2,
      maxBodyChars,
    )[0];
    if (
      etag === undefined ||
      etag.length === 0 ||
      etag.length > 4_096 ||
      calendarData === undefined ||
      calendarData.length === 0 ||
      calendarData.length > maxBodyChars
    ) {
      throw calDavError("response-invalid", false);
    }
    changes.push(
      Object.freeze({
        kind: "changed" as const,
        href,
        etag,
        calendarData,
      }),
    );
  }

  return Object.freeze({
    syncToken,
    changes: Object.freeze(changes),
  });
}

function normalizeMemberHref(value: string, collectionUrl: string): string {
  let member: URL;
  let collection: URL;
  try {
    collection = new URL(collectionUrl);
    member = new URL(value, collection);
  } catch {
    throw calDavError("hostile-link", false);
  }
  if (
    member.origin !== collection.origin ||
    member.username !== "" ||
    member.password !== "" ||
    member.hash !== "" ||
    member.search !== "" ||
    !member.pathname.startsWith(collection.pathname) ||
    member.pathname === collection.pathname
  ) {
    throw calDavError("hostile-link", false);
  }
  return member.pathname;
}

function directChildStatus(block: string): number | undefined {
  const withoutPropstats = block.replace(
    /<(?:[A-Za-z_][\w.-]*:)?propstat\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?propstat\s*>/gu,
    "",
  );
  const status = extractTextElements(withoutPropstats, "status", 2)[0];
  return status === undefined ? undefined : parseStatus(status);
}

function parseStatus(value: string): number {
  const match = /HTTP\/\d+(?:\.\d+)?\s+(\d{3})(?:\s|$)/iu.exec(value.trim());
  if (match?.[1] === undefined) {
    throw calDavError("response-invalid", false);
  }
  return Number(match[1]);
}

function hasElement(xml: string, localName: string): boolean {
  const expression = new RegExp(
    `<(?:[A-Za-z_][\\w.-]*:)?${escapeRegex(localName)}\\b`,
    "u",
  );
  return expression.test(xml);
}

function extractTextElements(
  xml: string,
  localName: string,
  maxMatches: number,
  maxTextChars = 16_000,
): string[] {
  return extractElements(xml, localName, maxMatches).map((value) =>
    decodeXmlText(stripXmlMarkup(value), maxTextChars),
  );
}

function extractElements(
  xml: string,
  localName: string,
  maxMatches: number,
): string[] {
  const escaped = escapeRegex(localName);
  const expression = new RegExp(
    `<(?:[A-Za-z_][\\w.-]*:)?${escaped}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z_][\\w.-]*:)?${escaped}\\s*>`,
    "gu",
  );
  const output: string[] = [];
  for (const match of xml.matchAll(expression)) {
    if (match[1] === undefined) {
      throw calDavError("response-invalid", false);
    }
    output.push(match[1]);
    if (output.length > maxMatches) break;
  }
  return output;
}

function stripXmlMarkup(value: string): string {
  const withCdata = value.replace(
    /<!\[CDATA\[([\s\S]*?)\]\]>/gu,
    (_match, body: string) => body,
  );
  if (/<[^>]+>/u.test(withCdata)) {
    return withCdata.replace(/<[^>]+>/gu, "");
  }
  return withCdata;
}

function decodeXmlText(value: string, maxChars: number): string {
  if (value.length > maxChars * 6 + 1_024) {
    throw calDavError("response-too-large", false);
  }
  const decoded = value.replace(
    /&(#x[0-9a-f]+|#[0-9]+|amp|apos|gt|lt|quot);/giu,
    (_match, entity: string) => decodeEntity(entity),
  );
  if (/&[A-Za-z#][^;\s]{0,32};/u.test(decoded) || decoded.length > maxChars) {
    throw calDavError("response-invalid", false);
  }
  return decoded;
}

function decodeEntity(entity: string): string {
  const normalized = entity.toLowerCase();
  const named: Readonly<Record<string, string>> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    quot: '"',
  };
  const known = named[normalized];
  if (known !== undefined) return known;
  const codePoint = normalized.startsWith("#x")
    ? Number.parseInt(normalized.slice(2), 16)
    : Number.parseInt(normalized.slice(1), 10);
  if (
    !Number.isInteger(codePoint) ||
    codePoint < 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    throw calDavError("response-invalid", false);
  }
  return String.fromCodePoint(codePoint);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function hasForbiddenControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (
      codePoint !== undefined &&
      ((codePoint >= 0 && codePoint <= 31) || codePoint === 127)
    ) {
      return true;
    }
  }
  return false;
}
