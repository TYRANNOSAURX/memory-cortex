import type {
  ConnectorHasher,
  ConnectorJsonObject,
  ConnectorJsonValue,
  SourceEvent,
} from "@memory-cortex/connector-sdk";

import { NOTION_API_VERSION, type NormalizedNotionConfig } from "./config.js";
import { notionError } from "./errors.js";
import { compareNotionStrings } from "./ordering.js";

export type NotionResourceKind = "data_source" | "database" | "page";

export interface NotionDiscoveredResource {
  readonly kind: NotionResourceKind;
  readonly id: string;
}

export interface NotionBlockSnapshot {
  readonly text: string;
  readonly revisionState: readonly ConnectorJsonValue[];
  readonly discovered: readonly NotionDiscoveredResource[];
}

export interface ScannedNotionResource {
  readonly key: string;
  readonly kind: NotionResourceKind;
  readonly id: string;
  readonly stateToken: string;
  readonly observedAt: string;
  readonly event: SourceEvent;
}

const NOTION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/u;
const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
const MAX_NORMALIZATION_NODES = 100_000;
const MAX_NORMALIZATION_DEPTH = 32;
const MAX_OBJECT_KEYS = 10_000;
const MAX_ARRAY_ITEMS = 100_000;
const MAX_STRING_CHARS = 2_000_000;

export function notionResourceKey(
  kind: NotionResourceKind,
  id: string,
): string {
  return `${kind}:${id}`;
}

export function notionExternalId(kind: NotionResourceKind, id: string): string {
  return `notion:${kind.replace("_", "-")}:${id}`;
}

export async function normalizeNotionPage(
  value: unknown,
  blocks: NotionBlockSnapshot,
  config: NormalizedNotionConfig,
  hasher: ConnectorHasher,
): Promise<ScannedNotionResource> {
  const object = baseObject(value, "page");
  if (object.inTrash) {
    return normalizeTombstone(object, config, hasher);
  }
  const properties = normalizePageProperties(object.record["properties"]);
  const title = pageTitle(properties);
  const sections = [`# ${title}`];
  if (Object.keys(properties).length > 0) {
    sections.push(`Properties\n${stableJson(properties)}`);
  }
  if (blocks.text.length > 0) sections.push(`Content\n${blocks.text}`);
  const body = boundedBody(sections.join("\n\n"), config.maxBodyChars);
  const parent = normalizeParent(object.record["parent"]);
  const metadata: ConnectorJsonObject = {
    notionApiVersion: NOTION_API_VERSION,
    notionObject: "page",
    notionId: object.id,
    parent,
    createdTime: object.createdTime,
    lastEditedTime: object.lastEditedTime,
  };
  const revision = await hasher.digestJson(
    {
      domain: "memory-cortex:notion:page-revision:v1",
      connectorInstanceId: config.connectorInstanceId,
      notionId: object.id,
      lastEditedTime: object.lastEditedTime,
      properties,
      blockState: blocks.revisionState,
      body,
      metadata,
    },
    "sha-256",
  );
  const eventRevision = `notion-page:${revision}`;
  return {
    key: notionResourceKey("page", object.id),
    kind: "page",
    id: object.id,
    stateToken: `upsert:${eventRevision}`,
    observedAt: object.lastEditedTime,
    event: {
      type: "upsert",
      revision: eventRevision,
      document: {
        external_id: notionExternalId("page", object.id),
        source: config.source,
        timestamp: object.lastEditedTime,
        ...(object.lastEditedBy === undefined
          ? {}
          : { author: object.lastEditedBy }),
        subject: title,
        body,
        metadata,
      },
    },
  };
}

export async function normalizeNotionDatabase(
  value: unknown,
  config: NormalizedNotionConfig,
  hasher: ConnectorHasher,
): Promise<{
  readonly resource: ScannedNotionResource;
  readonly dataSources: readonly NotionDiscoveredResource[];
}> {
  const object = baseObject(value, "database");
  if (object.inTrash) {
    return {
      resource: await normalizeTombstone(object, config, hasher),
      dataSources: [],
    };
  }
  const title = nonemptyTitle(object.record["title"], "Untitled database");
  const description = richText(object.record["description"]);
  const dataSources = normalizeDatabaseDataSources(
    object.record["data_sources"],
  );
  const body = boundedBody(
    [
      `# ${title}`,
      ...(description.length === 0 ? [] : [description]),
      `Data sources\n${stableJson(dataSources.map(({ id }) => ({ id })))}`,
    ].join("\n\n"),
    config.maxBodyChars,
  );
  const parent = normalizeParent(object.record["parent"]);
  const metadata: ConnectorJsonObject = {
    notionApiVersion: NOTION_API_VERSION,
    notionObject: "database",
    notionId: object.id,
    parent,
    createdTime: object.createdTime,
    lastEditedTime: object.lastEditedTime,
    isInline: optionalBoolean(object.record["is_inline"], false),
  };
  const revision = await hasher.digestJson(
    {
      domain: "memory-cortex:notion:database-revision:v1",
      connectorInstanceId: config.connectorInstanceId,
      notionId: object.id,
      lastEditedTime: object.lastEditedTime,
      title,
      description,
      dataSources: dataSources.map(({ kind, id }) => ({ kind, id })),
      body,
      metadata,
    },
    "sha-256",
  );
  const eventRevision = `notion-database:${revision}`;
  return {
    resource: {
      key: notionResourceKey("database", object.id),
      kind: "database",
      id: object.id,
      stateToken: `upsert:${eventRevision}`,
      observedAt: object.lastEditedTime,
      event: {
        type: "upsert",
        revision: eventRevision,
        document: {
          external_id: notionExternalId("database", object.id),
          source: config.source,
          timestamp: object.lastEditedTime,
          ...(object.lastEditedBy === undefined
            ? {}
            : { author: object.lastEditedBy }),
          subject: title,
          body,
          metadata,
        },
      },
    },
    dataSources,
  };
}

export async function normalizeNotionDataSource(
  value: unknown,
  config: NormalizedNotionConfig,
  hasher: ConnectorHasher,
): Promise<ScannedNotionResource> {
  const object = baseObject(value, "data_source");
  if (object.inTrash) {
    return normalizeTombstone(object, config, hasher);
  }
  const title = nonemptyTitle(object.record["title"], "Untitled data source");
  const description = richText(object.record["description"]);
  const properties = normalizeDataSourceProperties(object.record["properties"]);
  const body = boundedBody(
    [
      `# ${title}`,
      ...(description.length === 0 ? [] : [description]),
      `Schema\n${stableJson(properties)}`,
    ].join("\n\n"),
    config.maxBodyChars,
  );
  const parent = normalizeParent(object.record["parent"]);
  const databaseParent = normalizeParent(object.record["database_parent"]);
  const metadata: ConnectorJsonObject = {
    notionApiVersion: NOTION_API_VERSION,
    notionObject: "data_source",
    notionId: object.id,
    parent,
    databaseParent,
    createdTime: object.createdTime,
    lastEditedTime: object.lastEditedTime,
  };
  const revision = await hasher.digestJson(
    {
      domain: "memory-cortex:notion:data-source-revision:v1",
      connectorInstanceId: config.connectorInstanceId,
      notionId: object.id,
      lastEditedTime: object.lastEditedTime,
      title,
      description,
      properties,
      body,
      metadata,
    },
    "sha-256",
  );
  const eventRevision = `notion-data-source:${revision}`;
  return {
    key: notionResourceKey("data_source", object.id),
    kind: "data_source",
    id: object.id,
    stateToken: `upsert:${eventRevision}`,
    observedAt: object.lastEditedTime,
    event: {
      type: "upsert",
      revision: eventRevision,
      document: {
        external_id: notionExternalId("data_source", object.id),
        source: config.source,
        timestamp: object.lastEditedTime,
        ...(object.lastEditedBy === undefined
          ? {}
          : { author: object.lastEditedBy }),
        subject: title,
        body,
        metadata,
      },
    },
  };
}

export function notionObjectId(
  value: unknown,
  kind: NotionResourceKind,
): string {
  if (
    !isRecord(value) ||
    value["object"] !== kind ||
    !validNotionId(value["id"])
  ) {
    throw notionError("response-invalid", false);
  }
  return value["id"];
}

export function notionObjectIsInTrash(
  value: unknown,
  kind: NotionResourceKind,
): boolean {
  notionObjectId(value, kind);
  return requiredBoolean(
    (value as Readonly<Record<string, unknown>>)["in_trash"],
  );
}

export function richText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (!Array.isArray(value) || value.length > 10_000) {
    throw notionError("response-invalid", false);
  }
  return normalizeText(
    value
      .map((item) => {
        if (!isRecord(item)) throw notionError("response-invalid", false);
        if (typeof item["plain_text"] === "string") return item["plain_text"];
        const equation = item["equation"];
        if (isRecord(equation) && typeof equation["expression"] === "string") {
          return equation["expression"];
        }
        throw notionError("response-invalid", false);
      })
      .join(""),
  );
}

export function blockLine(value: unknown): string {
  if (
    !isRecord(value) ||
    value["object"] !== "block" ||
    !validNotionId(value["id"]) ||
    typeof value["type"] !== "string" ||
    value["type"].length < 1 ||
    value["type"].length > 128
  ) {
    throw notionError("response-invalid", false);
  }
  const type = value["type"];
  const detail = value[type];
  if (type === "divider") return "---";
  if (type === "breadcrumb") return "[breadcrumb]";
  if (type === "table_of_contents") return "[table of contents]";
  if (type === "child_page") {
    return `[child page] ${boundedDetailTitle(detail)}`.trim();
  }
  if (type === "child_database") {
    return `[child database] ${boundedDetailTitle(detail)}`.trim();
  }
  if (type === "equation") {
    return isRecord(detail) && typeof detail["expression"] === "string"
      ? normalizeText(detail["expression"])
      : "[equation]";
  }
  if (type === "table_row") {
    if (!isRecord(detail) || !Array.isArray(detail["cells"])) {
      throw notionError("response-invalid", false);
    }
    return detail["cells"].map((cell) => richText(cell)).join(" | ");
  }
  if (type === "code") {
    if (!isRecord(detail)) throw notionError("response-invalid", false);
    const content = richText(detail["rich_text"]);
    const language =
      typeof detail["language"] === "string"
        ? normalizeText(detail["language"])
        : "plain text";
    return `\`\`\`${language}\n${content}\n\`\`\``;
  }
  if (
    type === "image" ||
    type === "video" ||
    type === "audio" ||
    type === "file" ||
    type === "pdf" ||
    type === "bookmark" ||
    type === "embed" ||
    type === "link_preview"
  ) {
    if (!isRecord(detail)) return `[${type.replace("_", " ")}]`;
    const caption = richText(detail["caption"]);
    const url =
      (type === "bookmark" || type === "embed" || type === "link_preview") &&
      typeof detail["url"] === "string"
        ? normalizeText(detail["url"])
        : "";
    return [`[${type.replace("_", " ")}]`, caption, url]
      .filter((part) => part.length > 0)
      .join(" ");
  }
  if (isRecord(detail) && detail["rich_text"] !== undefined) {
    const text = richText(detail["rich_text"]);
    if (type === "to_do") {
      const checked = detail["checked"] === true ? "x" : " ";
      return `- [${checked}] ${text}`;
    }
    if (type === "bulleted_list_item") return `- ${text}`;
    if (type === "numbered_list_item") return `1. ${text}`;
    if (type === "quote") return `> ${text}`;
    if (type === "heading_1") return `# ${text}`;
    if (type === "heading_2") return `## ${text}`;
    if (type === "heading_3") return `### ${text}`;
    if (type === "heading_4") return `#### ${text}`;
    return text;
  }
  return `[${type.replace("_", " ")}]`;
}

export function blockType(value: unknown): string {
  if (!isRecord(value)) throw notionError("response-invalid", false);
  return boundedRequiredString(value["type"], 1, 128);
}

export function blockRevisionState(value: unknown): ConnectorJsonValue {
  if (!isRecord(value) || !validNotionId(value["id"])) {
    throw notionError("response-invalid", false);
  }
  const type = boundedRequiredString(value["type"], 1, 128);
  const lastEditedTime = timestamp(value["last_edited_time"]);
  const inTrash = requiredBoolean(value["in_trash"]);
  return {
    id: value["id"],
    type,
    lastEditedTime,
    inTrash,
    line: blockLine(value),
  };
}

export function discoveredFromBlock(
  value: unknown,
): NotionDiscoveredResource | null {
  if (!isRecord(value) || !validNotionId(value["id"])) {
    throw notionError("response-invalid", false);
  }
  if (value["type"] === "child_page") {
    return { kind: "page", id: value["id"] };
  }
  if (value["type"] === "child_database") {
    return { kind: "database", id: value["id"] };
  }
  return null;
}

export function blockHasChildren(value: unknown): boolean {
  if (!isRecord(value)) throw notionError("response-invalid", false);
  return requiredBoolean(value["has_children"]);
}

export function blockInTrash(value: unknown): boolean {
  if (!isRecord(value)) throw notionError("response-invalid", false);
  return requiredBoolean(value["in_trash"]);
}

export function blockId(value: unknown): string {
  if (!isRecord(value) || !validNotionId(value["id"])) {
    throw notionError("response-invalid", false);
  }
  return value["id"];
}

interface BaseObject {
  readonly record: Readonly<Record<string, unknown>>;
  readonly kind: NotionResourceKind;
  readonly id: string;
  readonly inTrash: boolean;
  readonly createdTime: string;
  readonly lastEditedTime: string;
  readonly lastEditedBy?: string;
}

function baseObject(value: unknown, kind: NotionResourceKind): BaseObject {
  if (
    !isRecord(value) ||
    value["object"] !== kind ||
    !validNotionId(value["id"])
  ) {
    throw notionError("response-invalid", false);
  }
  const createdTime = timestamp(value["created_time"]);
  const lastEditedTime = timestamp(value["last_edited_time"]);
  const inTrash = requiredBoolean(value["in_trash"]);
  const lastEditedBy = userId(value["last_edited_by"]);
  return {
    record: value,
    kind,
    id: value["id"],
    inTrash,
    createdTime,
    lastEditedTime,
    ...(lastEditedBy === undefined ? {} : { lastEditedBy }),
  };
}

async function normalizeTombstone(
  object: BaseObject,
  config: NormalizedNotionConfig,
  hasher: ConnectorHasher,
): Promise<ScannedNotionResource> {
  const revision = await hasher.digestJson(
    {
      domain: "memory-cortex:notion:trash-revision:v1",
      connectorInstanceId: config.connectorInstanceId,
      notionObject: object.kind,
      notionId: object.id,
      lastEditedTime: object.lastEditedTime,
      inTrash: true,
    },
    "sha-256",
  );
  const eventRevision = `notion-trash:${revision}`;
  return {
    key: notionResourceKey(object.kind, object.id),
    kind: object.kind,
    id: object.id,
    stateToken: `delete:${eventRevision}`,
    observedAt: object.lastEditedTime,
    event: {
      type: "delete",
      external_id: notionExternalId(object.kind, object.id),
      revision: eventRevision,
    },
  };
}

function normalizePageProperties(value: unknown): ConnectorJsonObject {
  if (!isRecord(value) || Object.keys(value).length > 2_000) {
    throw notionError("response-invalid", false);
  }
  const output = Object.create(null) as Record<string, ConnectorJsonValue>;
  for (const name of Object.keys(value).sort()) {
    const property = value[name];
    if (
      !isRecord(property) ||
      !boundedString(property["id"], 1, 512) ||
      !boundedString(property["type"], 1, 128)
    ) {
      throw notionError("response-invalid", false);
    }
    const type = property["type"];
    const normalizedName = normalizeText(name);
    if (Object.hasOwn(output, normalizedName)) {
      throw notionError("response-invalid", false);
    }
    output[normalizedName] = {
      id: property["id"],
      type,
      value: normalizePropertyValue(type, property[type], property),
    };
  }
  return output;
}

function normalizePropertyValue(
  type: string,
  value: unknown,
  property: Readonly<Record<string, unknown>>,
): ConnectorJsonValue {
  if (type === "title" || type === "rich_text") return richText(value);
  if (
    type === "number" ||
    type === "checkbox" ||
    type === "created_time" ||
    type === "last_edited_time" ||
    type === "email" ||
    type === "phone_number" ||
    type === "url"
  ) {
    return stablePrimitive(value);
  }
  if (type === "people") return userIds(value);
  if (type === "created_by" || type === "last_edited_by") {
    return userId(value) ?? null;
  }
  if (type === "relation") {
    if (!Array.isArray(value) || value.length > 100_000) {
      throw notionError("response-invalid", false);
    }
    const ids = value.map((item) => {
      if (!isRecord(item) || !validNotionId(item["id"])) {
        throw notionError("response-invalid", false);
      }
      return item["id"];
    });
    return {
      ids,
      hasMore: optionalBoolean(property["has_more"], false),
    };
  }
  if (type === "files") return normalizeFiles(value);
  return sanitizeJson(value, new NormalizationBudget(), 0, true);
}

function normalizeFiles(value: unknown): ConnectorJsonValue {
  if (!Array.isArray(value) || value.length > 10_000) {
    throw notionError("response-invalid", false);
  }
  return value.map((item) => {
    if (!isRecord(item) || !boundedString(item["name"], 0, 2_000)) {
      throw notionError("response-invalid", false);
    }
    const type =
      typeof item["type"] === "string" && item["type"].length <= 128
        ? item["type"]
        : "unknown";
    const fileUpload = item["file_upload"];
    return {
      name: normalizeText(item["name"]),
      type,
      ...(isRecord(fileUpload) && validNotionId(fileUpload["id"])
        ? { fileUploadId: fileUpload["id"] }
        : {}),
    };
  });
}

function normalizeDataSourceProperties(value: unknown): ConnectorJsonObject {
  if (!isRecord(value) || Object.keys(value).length > 2_000) {
    throw notionError("response-invalid", false);
  }
  const output = Object.create(null) as Record<string, ConnectorJsonValue>;
  const budget = new NormalizationBudget();
  for (const name of Object.keys(value).sort()) {
    const normalizedName = normalizeText(name);
    if (Object.hasOwn(output, normalizedName)) {
      throw notionError("response-invalid", false);
    }
    output[normalizedName] = sanitizeJson(value[name], budget, 0, true);
  }
  return output;
}

function normalizeDatabaseDataSources(
  value: unknown,
): readonly NotionDiscoveredResource[] {
  if (!Array.isArray(value) || value.length > 10_000) {
    throw notionError("response-invalid", false);
  }
  const resources = value.map((item) => {
    if (!isRecord(item) || !validNotionId(item["id"])) {
      throw notionError("response-invalid", false);
    }
    return Object.freeze({ kind: "data_source" as const, id: item["id"] });
  });
  resources.sort((left, right) => compareNotionStrings(left.id, right.id));
  if (new Set(resources.map(({ id }) => id)).size !== resources.length) {
    throw notionError("response-invalid", false);
  }
  return resources;
}

function normalizeParent(value: unknown): ConnectorJsonValue {
  if (!isRecord(value) || !boundedString(value["type"], 1, 128)) {
    throw notionError("response-invalid", false);
  }
  const type = value["type"];
  if (type === "workspace") {
    if (value["workspace"] !== true)
      throw notionError("response-invalid", false);
    return { type, workspace: true };
  }
  const field = `${type}`;
  const id = value[field];
  if (!validNotionId(id)) throw notionError("response-invalid", false);
  return { type, id };
}

function pageTitle(properties: ConnectorJsonObject): string {
  for (const property of Object.values(properties)) {
    if (
      isJsonRecord(property) &&
      property["type"] === "title" &&
      typeof property["value"] === "string" &&
      property["value"].trim().length > 0
    ) {
      return boundedSubject(property["value"]);
    }
  }
  return "Untitled page";
}

function nonemptyTitle(value: unknown, fallback: string): string {
  const title = richText(value).trim();
  return boundedSubject(title.length === 0 ? fallback : title);
}

function boundedSubject(value: string): string {
  return value.length <= 998 ? value : value.slice(0, 998);
}

function boundedBody(value: string, maximum: number): string {
  if (value.length > maximum) throw notionError("response-too-large", false);
  return value;
}

function stableJson(value: ConnectorJsonValue): string {
  return JSON.stringify(value, null, 2);
}

function stablePrimitive(value: unknown): ConnectorJsonValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") return normalizeText(value);
  throw notionError("response-invalid", false);
}

class NormalizationBudget {
  nodes = 0;

  take(): void {
    this.nodes += 1;
    if (this.nodes > MAX_NORMALIZATION_NODES) {
      throw notionError("response-too-large", false);
    }
  }
}

function sanitizeJson(
  value: unknown,
  budget: NormalizationBudget,
  depth: number,
  omitFileCapabilities: boolean,
): ConnectorJsonValue {
  budget.take();
  if (depth > MAX_NORMALIZATION_DEPTH) {
    throw notionError("response-too-large", false);
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw notionError("response-invalid", false);
    return value;
  }
  if (typeof value === "string") return normalizeText(value);
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_ITEMS) {
      throw notionError("response-too-large", false);
    }
    return value.map((item) =>
      sanitizeJson(item, budget, depth + 1, omitFileCapabilities),
    );
  }
  if (!isRecord(value)) throw notionError("response-invalid", false);
  const keys = Object.keys(value).sort();
  if (keys.length > MAX_OBJECT_KEYS) {
    throw notionError("response-too-large", false);
  }
  const output = Object.create(null) as Record<string, ConnectorJsonValue>;
  for (const key of keys) {
    if (
      omitFileCapabilities &&
      (key === "expiry_time" ||
        (key === "url" &&
          (isRecord(value["file"]) || value["type"] === "file")))
    ) {
      continue;
    }
    const normalizedKey = normalizeText(key);
    if (Object.hasOwn(output, normalizedKey)) {
      throw notionError("response-invalid", false);
    }
    output[normalizedKey] = sanitizeJson(
      value[key],
      budget,
      depth + 1,
      omitFileCapabilities,
    );
  }
  return output;
}

function userIds(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > 100_000) {
    throw notionError("response-invalid", false);
  }
  return value.map((item) => {
    const id = userId(item);
    if (id === undefined) throw notionError("response-invalid", false);
    return id;
  });
}

function userId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (
    !isRecord(value) ||
    value["object"] !== "user" ||
    !validNotionId(value["id"])
  ) {
    throw notionError("response-invalid", false);
  }
  return value["id"];
}

function timestamp(value: unknown): string {
  if (
    typeof value !== "string" ||
    !ISO_TIMESTAMP.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw notionError("response-invalid", false);
  }
  return value;
}

function requiredBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw notionError("response-invalid", false);
  return value;
}

function optionalBoolean(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return requiredBoolean(value);
}

function boundedDetailTitle(value: unknown): string {
  if (!isRecord(value)) return "";
  return typeof value["title"] === "string"
    ? normalizeText(value["title"])
    : "";
}

function normalizeText(value: string): string {
  if (value.length > MAX_STRING_CHARS) {
    throw notionError("response-too-large", false);
  }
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
  return output;
}

function boundedRequiredString(
  value: unknown,
  minimum: number,
  maximum: number,
): string {
  if (!boundedString(value, minimum, maximum)) {
    throw notionError("response-invalid", false);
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

function validNotionId(value: unknown): value is string {
  return typeof value === "string" && NOTION_ID.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRecord(
  value: ConnectorJsonValue,
): value is Readonly<Record<string, ConnectorJsonValue>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
