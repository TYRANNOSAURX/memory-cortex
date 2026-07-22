import { SourceConnectorError } from "@memory-cortex/connector-sdk";

const MAX_XML_DEPTH = 32;
const MAX_XML_NODES = 20_000;
const MAX_ATTRIBUTES_PER_ELEMENT = 64;

interface XmlElement {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly XmlElement[];
  readonly content: readonly (string | XmlElement)[];
  readonly text: string;
}

interface MutableXmlElement {
  name: string;
  attributes: Record<string, string>;
  children: MutableXmlElement[];
  contentParts: (string | MutableXmlElement)[];
  textParts: string[];
}

export interface ParsedFeedEntry {
  readonly identity: string | null;
  readonly identityKind: "atom-id" | "rss-guid" | "link" | "derived-content";
  readonly title: string;
  readonly body: string;
  readonly link: string | null;
  readonly author: string | null;
  readonly timestamp: string | null;
  readonly ordinal: number;
}

export interface ParsedFeed {
  readonly format: "atom" | "rss2";
  readonly title: string;
  readonly updated: string | null;
  readonly nextUrl: string | null;
  readonly entries: readonly ParsedFeedEntry[];
}

export function parseFeedXml(xml: string, maxItems: number): ParsedFeed {
  const root = parseXml(xml);
  const rootName = localName(root.name);
  if (rootName === "rss") return parseRss(root, maxItems);
  if (rootName === "feed" && namespaceLooksAtom(root.name, root.attributes)) {
    return parseAtom(root, maxItems);
  }
  throw new SourceConnectorError("response-invalid", false);
}

function parseRss(root: XmlElement, maxItems: number): ParsedFeed {
  const channel = child(root, "channel");
  if (channel === null) {
    throw new SourceConnectorError("response-invalid", false);
  }
  const itemNodes = children(channel, "item");
  if (itemNodes.length > maxItems) {
    throw new SourceConnectorError("response-too-large", false);
  }
  return Object.freeze({
    format: "rss2" as const,
    title: cleanText(childText(channel, "title")),
    updated: parseTimestamp(
      firstNonEmpty(
        childText(channel, "lastBuildDate"),
        childText(channel, "pubDate"),
      ),
    ),
    nextUrl: nextLink(channel),
    entries: Object.freeze(
      itemNodes.map((item, ordinal) => {
        const guid = cleanText(childText(item, "guid"));
        const link = cleanUrlText(childText(item, "link"));
        const title = cleanText(childText(item, "title"));
        const encoded = children(item, "encoded").at(0);
        const description = child(item, "description");
        const body = contentText(encoded ?? description) || title;
        const identity = firstNonEmpty(guid, link);
        return Object.freeze({
          identity: identity || null,
          identityKind: guid ? "rss-guid" : link ? "link" : "derived-content",
          title,
          body,
          link: link || null,
          author:
            firstNonEmpty(
              cleanText(childText(item, "creator")),
              cleanText(childText(item, "author")),
            ) || null,
          timestamp: parseTimestamp(
            firstNonEmpty(childText(item, "pubDate"), childText(item, "date")),
          ),
          ordinal,
        });
      }),
    ),
  });
}

function parseAtom(root: XmlElement, maxItems: number): ParsedFeed {
  const entryNodes = children(root, "entry");
  if (entryNodes.length > maxItems) {
    throw new SourceConnectorError("response-too-large", false);
  }
  return Object.freeze({
    format: "atom" as const,
    title: contentText(child(root, "title")),
    updated: parseTimestamp(childText(root, "updated")),
    nextUrl: nextLink(root),
    entries: Object.freeze(
      entryNodes.map((entry, ordinal) => {
        const id = cleanText(childText(entry, "id"));
        const link = atomAlternateLink(entry);
        const title = contentText(child(entry, "title"));
        const body =
          contentText(child(entry, "content")) ||
          contentText(child(entry, "summary")) ||
          title;
        return Object.freeze({
          identity: firstNonEmpty(id, link) || null,
          identityKind: id ? "atom-id" : link ? "link" : "derived-content",
          title,
          body,
          link: link || null,
          author: atomAuthor(entry) || atomAuthor(root) || null,
          timestamp: parseTimestamp(
            firstNonEmpty(
              childText(entry, "updated"),
              childText(entry, "published"),
            ),
          ),
          ordinal,
        });
      }),
    ),
  });
}

function parseXml(xml: string): XmlElement {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(xml) || xml.includes("\u0000")) {
    throw new SourceConnectorError("response-invalid", false);
  }
  let index = 0;
  let nodes = 0;
  const roots: MutableXmlElement[] = [];
  const stack: MutableXmlElement[] = [];
  while (index < xml.length) {
    const open = xml.indexOf("<", index);
    if (open < 0) {
      appendText(stack, decodeEntities(xml.slice(index)));
      break;
    }
    appendText(stack, decodeEntities(xml.slice(index, open)));
    if (xml.startsWith("<!--", open)) {
      index = requireTerminator(xml, open + 4, "-->") + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", open)) {
      const end = requireTerminator(xml, open + 9, "]]>");
      appendText(stack, xml.slice(open + 9, end));
      index = end + 3;
      continue;
    }
    if (xml.startsWith("<?", open)) {
      index = requireTerminator(xml, open + 2, "?>") + 2;
      continue;
    }
    const end = findTagEnd(xml, open + 1);
    const raw = xml.slice(open + 1, end).trim();
    if (!raw || raw.startsWith("!")) {
      throw new SourceConnectorError("response-invalid", false);
    }
    if (raw.startsWith("/")) {
      const closingName = raw.slice(1).trim();
      const current = stack.pop();
      if (current === undefined || current.name !== closingName) {
        throw new SourceConnectorError("response-invalid", false);
      }
      index = end + 1;
      continue;
    }
    const selfClosing = raw.endsWith("/");
    const parsed = parseStartTag(selfClosing ? raw.slice(0, -1).trim() : raw);
    nodes += 1;
    if (nodes > MAX_XML_NODES || stack.length + 1 > MAX_XML_DEPTH) {
      throw new SourceConnectorError("response-too-large", false);
    }
    const element: MutableXmlElement = {
      name: parsed.name,
      attributes: parsed.attributes,
      children: [],
      contentParts: [],
      textParts: [],
    };
    const parent = stack.at(-1);
    if (parent === undefined) roots.push(element);
    else {
      parent.children.push(element);
      parent.contentParts.push(element);
    }
    if (!selfClosing) stack.push(element);
    index = end + 1;
  }
  if (stack.length !== 0 || roots.length !== 1 || roots[0] === undefined) {
    throw new SourceConnectorError("response-invalid", false);
  }
  return freezeElement(roots[0]);
}

function parseStartTag(raw: string): {
  readonly name: string;
  readonly attributes: Record<string, string>;
} {
  let index = 0;
  while (index < raw.length && !isSpace(raw[index] ?? "")) index += 1;
  const name = raw.slice(0, index);
  if (!isXmlName(name)) {
    throw new SourceConnectorError("response-invalid", false);
  }
  const attributes: Record<string, string> = Object.create(null);
  while (index < raw.length) {
    while (isSpace(raw[index] ?? "")) index += 1;
    if (index >= raw.length) break;
    const start = index;
    while (
      index < raw.length &&
      !isSpace(raw[index] ?? "") &&
      raw[index] !== "="
    ) {
      index += 1;
    }
    const attributeName = raw.slice(start, index);
    if (!isXmlName(attributeName) || attributeName in attributes) {
      throw new SourceConnectorError("response-invalid", false);
    }
    while (isSpace(raw[index] ?? "")) index += 1;
    if (raw[index] !== "=") {
      throw new SourceConnectorError("response-invalid", false);
    }
    index += 1;
    while (isSpace(raw[index] ?? "")) index += 1;
    const quote = raw[index];
    if (quote !== '"' && quote !== "'") {
      throw new SourceConnectorError("response-invalid", false);
    }
    index += 1;
    const valueStart = index;
    while (index < raw.length && raw[index] !== quote) index += 1;
    if (index >= raw.length) {
      throw new SourceConnectorError("response-invalid", false);
    }
    attributes[attributeName] = decodeEntities(raw.slice(valueStart, index));
    index += 1;
    if (Object.keys(attributes).length > MAX_ATTRIBUTES_PER_ELEMENT) {
      throw new SourceConnectorError("response-too-large", false);
    }
  }
  return { name, attributes };
}

function decodeEntities(value: string): string {
  let output = "";
  let index = 0;
  while (index < value.length) {
    const open = value.indexOf("&", index);
    if (open < 0) return output + value.slice(index);
    output += value.slice(index, open);
    const close = value.indexOf(";", open + 1);
    if (close < 0 || close - open > 33) {
      throw new SourceConnectorError("response-invalid", false);
    }
    const entity = value.slice(open + 1, close);
    const named: Readonly<Record<string, string>> = {
      amp: "&",
      apos: "'",
      gt: ">",
      lt: "<",
      quot: '"',
    };
    const direct = named[entity];
    if (direct !== undefined) {
      output += direct;
    } else {
      const numeric = /^#x[0-9A-Fa-f]+$/u.test(entity)
        ? Number.parseInt(entity.slice(2), 16)
        : /^#[0-9]+$/u.test(entity)
          ? Number.parseInt(entity.slice(1), 10)
          : Number.NaN;
      if (
        !Number.isSafeInteger(numeric) ||
        numeric < 1 ||
        numeric > 0x10ffff ||
        (numeric >= 0xd800 && numeric <= 0xdfff)
      ) {
        throw new SourceConnectorError("response-invalid", false);
      }
      output += String.fromCodePoint(numeric);
    }
    index = close + 1;
  }
  return output;
}

function findTagEnd(xml: string, start: number): number {
  let quote: string | null = null;
  for (let index = start; index < xml.length; index += 1) {
    const character = xml[index] ?? "";
    if (quote !== null) {
      if (character === quote) quote = null;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ">") {
      return index;
    }
  }
  throw new SourceConnectorError("response-invalid", false);
}

function requireTerminator(
  xml: string,
  start: number,
  terminator: string,
): number {
  const end = xml.indexOf(terminator, start);
  if (end < 0) throw new SourceConnectorError("response-invalid", false);
  return end;
}

function freezeElement(value: MutableXmlElement): XmlElement {
  const children = value.children.map(freezeElement);
  const childMap = new Map(
    value.children.map((child, index) => [
      child,
      children[index] as XmlElement,
    ]),
  );
  return Object.freeze({
    name: value.name,
    attributes: Object.freeze({ ...value.attributes }),
    children: Object.freeze(children),
    content: Object.freeze(
      value.contentParts.map((part) =>
        typeof part === "string" ? part : (childMap.get(part) as XmlElement),
      ),
    ),
    text: value.textParts.join(""),
  });
}

function appendText(stack: MutableXmlElement[], value: string): void {
  if (!value) return;
  const current = stack.at(-1);
  if (current === undefined) {
    if (value.trim()) throw new SourceConnectorError("response-invalid", false);
    return;
  }
  current.textParts.push(value);
  current.contentParts.push(value);
}

function child(element: XmlElement, wanted: string): XmlElement | null {
  return children(element, wanted).at(0) ?? null;
}

function children(element: XmlElement, wanted: string): readonly XmlElement[] {
  return element.children.filter(
    (candidate) => localName(candidate.name) === wanted,
  );
}

function childText(element: XmlElement, wanted: string): string {
  return child(element, wanted)?.text ?? "";
}

function localName(name: string): string {
  return (name.split(":").at(-1) ?? name).toLowerCase();
}

function namespaceLooksAtom(
  name: string,
  attributes: Readonly<Record<string, string>>,
): boolean {
  if (name.includes(":")) {
    const prefix = name.slice(0, name.indexOf(":"));
    return attributes[`xmlns:${prefix}`] === "http://www.w3.org/2005/Atom";
  }
  return attributes["xmlns"] === "http://www.w3.org/2005/Atom";
}

function nextLink(element: XmlElement): string | null {
  for (const link of children(element, "link")) {
    if ((link.attributes["rel"] ?? "").toLowerCase() === "next") {
      const href = cleanUrlText(link.attributes["href"] ?? link.text);
      if (href) return href;
    }
  }
  return null;
}

function atomAlternateLink(element: XmlElement): string {
  let fallback = "";
  for (const link of children(element, "link")) {
    const href = cleanUrlText(link.attributes["href"] ?? "");
    if (!href) continue;
    const rel = (link.attributes["rel"] ?? "alternate").toLowerCase();
    if (rel === "alternate") return href;
    if (!fallback) fallback = href;
  }
  return fallback;
}

function atomAuthor(element: XmlElement): string {
  const author = child(element, "author");
  return author === null ? "" : cleanText(childText(author, "name"));
}

function contentText(element: XmlElement | null): string {
  if (element === null) return "";
  return cleanText(stripMarkup(deepText(element)));
}

function deepText(element: XmlElement): string {
  return element.content
    .map((part) => (typeof part === "string" ? part : deepText(part)))
    .join(" ");
}

function stripMarkup(value: string): string {
  return value
    .replace(
      /<\s*(?:script|style)\b[^>]*>[\s\S]*?<\s*\/\s*(?:script|style)\s*>/giu,
      " ",
    )
    .replace(/<[^>]{0,4096}>/gu, " ")
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'");
}

function cleanText(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function cleanUrlText(value: string): string {
  const cleaned = cleanText(value);
  return cleaned.length <= 8_192 ? cleaned : "";
}

function parseTimestamp(value: string): string | null {
  const cleaned = cleanText(value);
  if (!cleaned) return null;
  const milliseconds = Date.parse(cleaned);
  return Number.isFinite(milliseconds)
    ? new Date(milliseconds).toISOString()
    : null;
}

function firstNonEmpty(...values: readonly string[]): string {
  return values.find((value) => cleanText(value).length > 0) ?? "";
}

function isSpace(value: string): boolean {
  return value === " " || value === "\t" || value === "\n" || value === "\r";
}

function isXmlName(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_.:-]{0,255}$/u.test(value);
}
