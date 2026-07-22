import {
  ConnectorCursorSchema,
  SourceConnectorError,
  defineConnector,
  validateConnectorManifest,
  type AuthState,
  type ConnectorAuthorContext,
  type ConnectorAuthenticationContext,
  type ConnectorCancellationSignal,
  type ConnectorCursor,
  type ConnectorDefinition,
  type ConnectorJsonObject,
  type ConnectorJsonValue,
  type ConnectorManifest,
  type ConnectorPollContext,
  type SourceConnector,
  type SourceEvent,
  type SourcePage,
} from "@memory-cortex/connector-sdk";

import { parseFeedXml, type ParsedFeedEntry } from "./xml.js";

export { parseFeedXml, type ParsedFeed, type ParsedFeedEntry } from "./xml.js";

export const RSS_CONNECTOR_TYPE = "community.rss-feed";
const DEFAULT_MAX_ITEMS = 200;
const DEFAULT_MAX_FEED_PAGES = 3;
const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_RETRY_DELAY_MS = 250;
const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;
const DEFAULT_MAX_TRACKED_ENTRIES = 1_000;
const MAX_TEXT_LENGTH = 1_000_000;
const MAX_OUTPUT_CHARACTERS = 3_500_000;
const FALLBACK_TIMESTAMP = "1970-01-01T00:00:00.000Z";

export const manifest: ConnectorManifest = validateConnectorManifest({
  manifestVersion: 1,
  connectorType: RSS_CONNECTOR_TYPE,
  sdkCompatibility: { minimum: "1.0.0", maximumExclusive: "2.0.0" },
  displayName: "RSS and Atom feeds",
  capabilities: ["initial-sync", "incremental-sync"],
  authType: "none",
  sourceKinds: ["feed-entry"],
  configuration: {
    schemaVersion: 1,
    jsonSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
      required: ["feedUrl"],
      properties: {
        feedUrl: { type: "string", format: "uri", maxLength: 8192 },
        allowedHosts: {
          type: "array",
          maxItems: 16,
          uniqueItems: true,
          items: { type: "string", minLength: 1, maxLength: 253 },
        },
        maxItems: { type: "integer", minimum: 1, maximum: 500 },
        maxFeedPages: { type: "integer", minimum: 1, maximum: 10 },
        maxResponseBytes: {
          type: "integer",
          minimum: 1024,
          maximum: 5242880,
        },
        requestTimeoutMs: { type: "integer", minimum: 500, maximum: 120000 },
        maxAttempts: { type: "integer", minimum: 1, maximum: 5 },
        baseRetryDelayMs: { type: "integer", minimum: 0, maximum: 10000 },
        maxRetryAfterMs: { type: "integer", minimum: 0, maximum: 300000 },
        maxTrackedEntries: { type: "integer", minimum: 1, maximum: 2000 },
      },
    },
  },
});

export type RssConnectorSettings = ConnectorJsonObject & {
  readonly feedUrl: string;
  readonly allowedHosts: readonly string[];
  readonly maxItems: number;
  readonly maxFeedPages: number;
  readonly maxResponseBytes: number;
  readonly requestTimeoutMs: number;
  readonly maxAttempts: number;
  readonly baseRetryDelayMs: number;
  readonly maxRetryAfterMs: number;
  readonly maxTrackedEntries: number;
};

export interface RssTransportRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly maxResponseBytes: number;
}

export interface RssTransportResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly location?: string;
}

export interface RssTransport {
  request(input: RssTransportRequest): Promise<RssTransportResponse>;
}

interface SeenRevision extends ConnectorJsonObject {
  readonly id: string;
  readonly revision: string;
}

interface RssCursorPosition extends ConnectorJsonObject {
  readonly version: 1;
  readonly seen: readonly SeenRevision[];
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly singlePage: boolean;
}

interface ParsedCursor {
  readonly sequence: number;
  readonly position: RssCursorPosition;
}

interface NormalizedEntry {
  readonly event: SourceEvent;
  readonly id: string;
  readonly revision: string;
  readonly timestamp: string;
  readonly ordinal: number;
}

interface FeedScan {
  readonly entries: readonly ParsedFeedEntry[];
  readonly format: "atom" | "rss2";
  readonly feedTitle: string;
  readonly observedAt: string;
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly singlePage: boolean;
  readonly notModified: boolean;
}

class RssFeedConnector implements SourceConnector {
  readonly connectorType = RSS_CONNECTOR_TYPE;
  readonly manifest = manifest;

  constructor(
    readonly instanceId: string,
    readonly settings: RssConnectorSettings,
    readonly author: ConnectorAuthorContext,
    readonly transport: RssTransport,
  ) {}

  async authenticate(
    context: ConnectorAuthenticationContext,
  ): Promise<AuthState> {
    assertActive(context.cancellation);
    return Object.freeze({ status: "ready", secretRefs: [], metadata: {} });
  }

  async *poll(
    cursor: ConnectorCursor | null,
    context: ConnectorPollContext,
  ): AsyncIterable<SourcePage> {
    const prior = parseCursor(
      cursor,
      this.instanceId,
      this.settings.maxTrackedEntries,
    );
    assertActive(context.cancellation);
    const scan = await this.scan(prior.position, context.cancellation);
    assertActive(context.cancellation);
    if (scan.notModified) return;

    const normalized = await Promise.all(
      scan.entries.map((entry) => this.normalizeEntry(entry, scan)),
    );
    assertUniqueEntries(normalized);
    const priorRevisions = new Map(
      prior.position.seen.map(({ id, revision }) => [id, revision]),
    );
    const events = normalized
      .filter(({ id, revision }) => priorRevisions.get(id) !== revision)
      .sort((left, right) => left.id.localeCompare(right.id, "en"))
      .map(({ event }) => event);
    if (
      canonical(events as unknown as ConnectorJsonValue).length >
      MAX_OUTPUT_CHARACTERS
    ) {
      throw new SourceConnectorError("response-too-large", false);
    }
    const seen = mergeSeen(
      normalized,
      prior.position.seen,
      this.settings.maxTrackedEntries,
    );
    const position: RssCursorPosition = Object.freeze({
      version: 1,
      seen,
      etag: scan.singlePage ? scan.etag : null,
      lastModified: scan.singlePage ? scan.lastModified : null,
      singlePage: scan.singlePage,
    });
    if (
      events.length === 0 &&
      canonical(position) === canonical(prior.position)
    )
      return;
    const sequence = prior.sequence + 1;
    const pageIdentity: ConnectorJsonObject = {
      connectorType: this.connectorType,
      instanceId: this.instanceId,
      priorPosition: prior.position,
      nextPosition: position,
      events: events as unknown as ConnectorJsonValue,
    };
    const digest = await this.author.hasher.digestJson(pageIdentity, "sha-256");
    assertActive(context.cancellation);
    yield {
      events,
      checkpoint: {
        connectorId: this.instanceId,
        cursor: { connectorId: this.instanceId, position, sequence },
        pageId: `rss-feed:${digest}`,
        eventCount: events.length,
        observedAt: scan.observedAt,
      },
    };
  }

  private async scan(
    prior: RssCursorPosition,
    cancellation: ConnectorCancellationSignal,
  ): Promise<FeedScan> {
    const entries: ParsedFeedEntry[] = [];
    const visited = new Set<string>();
    let currentUrl = this.settings.feedUrl;
    let page = 0;
    let format: "atom" | "rss2" | null = null;
    let feedTitle = "";
    let observedAt = FALLBACK_TIMESTAMP;
    let etag: string | null = null;
    let lastModified: string | null = null;
    let responseBytes = 0;
    while (true) {
      assertActive(cancellation);
      if (page >= this.settings.maxFeedPages) {
        throw new SourceConnectorError("response-too-large", false);
      }
      const canonicalUrl = requireAllowedUrl(
        currentUrl,
        this.settings.allowedHosts,
      );
      if (visited.has(canonicalUrl)) {
        throw new SourceConnectorError("response-invalid", false);
      }
      visited.add(canonicalUrl);
      const headers: Record<string, string> = {
        accept:
          "application/atom+xml, application/rss+xml, application/xml, text/xml;q=0.9",
      };
      if (page === 0 && prior.singlePage) {
        if (prior.etag !== null) headers["if-none-match"] = prior.etag;
        if (prior.lastModified !== null)
          headers["if-modified-since"] = prior.lastModified;
      }
      const response = await this.requestWithPolicy(
        canonicalUrl,
        headers,
        cancellation,
      );
      if (response.status === 304) {
        if (
          page !== 0 ||
          (!headers["if-none-match"] && !headers["if-modified-since"])
        ) {
          throw new SourceConnectorError("response-invalid", false);
        }
        return {
          entries: [],
          format: "rss2",
          feedTitle: "",
          observedAt: FALLBACK_TIMESTAMP,
          etag: prior.etag,
          lastModified: prior.lastModified,
          singlePage: true,
          notModified: true,
        };
      }
      if (response.status !== 200) classifyStatus(response.status);
      responseBytes += response.body.byteLength;
      if (responseBytes > this.settings.maxResponseBytes) {
        throw new SourceConnectorError("response-too-large", false);
      }
      if (page === 0) {
        etag = boundedHeader(response.headers["etag"]);
        lastModified = boundedHeader(response.headers["last-modified"]);
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(response.body);
      } catch {
        throw new SourceConnectorError("response-invalid", false);
      }
      const remaining = this.settings.maxItems - entries.length;
      if (remaining <= 0)
        throw new SourceConnectorError("response-too-large", false);
      const parsed = parseFeedXml(text, remaining);
      if (format !== null && format !== parsed.format) {
        throw new SourceConnectorError("response-invalid", false);
      }
      format = parsed.format;
      if (!feedTitle) feedTitle = parsed.title;
      observedAt = laterTimestamp(
        observedAt,
        parsed.updated ?? headerTimestamp(response.headers),
      );
      entries.push(...parsed.entries);
      page += 1;
      if (parsed.nextUrl === null) break;
      currentUrl = resolveContinuation(
        parsed.nextUrl,
        canonicalUrl,
        this.settings.allowedHosts,
      );
    }
    return Object.freeze({
      entries: Object.freeze(entries),
      format: format ?? "rss2",
      feedTitle,
      observedAt,
      etag,
      lastModified,
      singlePage: page === 1,
      notModified: false,
    });
  }

  private async requestWithPolicy(
    initialUrl: string,
    headers: Readonly<Record<string, string>>,
    cancellation: ConnectorCancellationSignal,
  ): Promise<RssTransportResponse> {
    let currentUrl = initialUrl;
    let redirects = 0;
    for (let attempt = 0; attempt < this.settings.maxAttempts; attempt += 1) {
      assertActive(cancellation);
      let response: RssTransportResponse;
      try {
        response = await requestWithAbort(
          this.transport,
          {
            url: currentUrl,
            headers,
            maxResponseBytes: this.settings.maxResponseBytes,
          },
          cancellation,
          this.settings.requestTimeoutMs,
        );
      } catch (error) {
        if (error instanceof SourceConnectorError) throw error;
        if (attempt + 1 >= this.settings.maxAttempts) {
          throw new SourceConnectorError("provider-unavailable", true);
        }
        await this.retrySleep(
          backoff(attempt, this.settings.baseRetryDelayMs),
          cancellation,
        );
        continue;
      }
      assertActive(cancellation);
      if (isRedirect(response.status)) {
        if (response.location === undefined || redirects >= 3) {
          throw new SourceConnectorError("hostile-link", false);
        }
        currentUrl = resolveContinuation(
          response.location,
          currentUrl,
          this.settings.allowedHosts,
        );
        redirects += 1;
        attempt -= 1;
        continue;
      }
      if (response.body.byteLength > this.settings.maxResponseBytes) {
        throw new SourceConnectorError("response-too-large", false);
      }
      if (response.status === 429) {
        const retryAfterMs = retryAfter(
          response.headers["retry-after"],
          this.author.clock.now(),
          this.settings.maxRetryAfterMs,
        );
        if (attempt + 1 >= this.settings.maxAttempts) {
          throw new SourceConnectorError("throttled", true, retryAfterMs);
        }
        await this.retrySleep(retryAfterMs, cancellation);
        continue;
      }
      if (response.status === 408 || response.status >= 500) {
        if (attempt + 1 >= this.settings.maxAttempts) {
          throw new SourceConnectorError("provider-unavailable", true);
        }
        await this.retrySleep(
          backoff(attempt, this.settings.baseRetryDelayMs),
          cancellation,
        );
        continue;
      }
      return response;
    }
    throw new SourceConnectorError("provider-unavailable", true);
  }

  private async retrySleep(
    milliseconds: number,
    cancellation: ConnectorCancellationSignal,
  ): Promise<void> {
    assertActive(cancellation);
    await Promise.race([
      this.author.clock.sleep(milliseconds),
      cancellation.wait().then(() => {
        throw new SourceConnectorError("cancelled", false);
      }),
    ]);
    assertActive(cancellation);
  }

  private async normalizeEntry(
    entry: ParsedFeedEntry,
    scan: FeedScan,
  ): Promise<NormalizedEntry> {
    const timestamp = entry.timestamp ?? scan.observedAt;
    const rawIdentity =
      entry.identity ??
      (await this.author.hasher.digestJson(
        {
          feedUrl: this.settings.feedUrl,
          title: entry.title,
          timestamp,
          body: entry.body,
        },
        "sha-256",
      ));
    const idDigest = await this.author.hasher.digestJson(
      {
        feedUrl: this.settings.feedUrl,
        identityKind: entry.identityKind,
        identity: rawIdentity,
      },
      "sha-256",
    );
    const id = `feed-entry:${idDigest}`;
    const body = boundedText(entry.body || entry.title);
    const metadata: ConnectorJsonObject = {
      format: scan.format,
      feedTitle: boundedText(scan.feedTitle),
      identityKind: entry.identityKind,
      ...(entry.link === null ? {} : { link: entry.link }),
    };
    const revisionDigest = await this.author.hasher.digestJson(
      {
        id,
        timestamp,
        title: entry.title,
        body,
        author: entry.author,
        metadata,
      },
      "sha-256",
    );
    const revision = `feed-revision:${revisionDigest}`;
    const event: SourceEvent = {
      type: "upsert",
      revision,
      document: {
        external_id: id,
        source: "rss-atom-feed",
        timestamp,
        ...(entry.author === null ? {} : { author: boundedText(entry.author) }),
        ...(entry.title ? { subject: boundedText(entry.title) } : {}),
        body,
        metadata,
      },
    };
    return Object.freeze({
      event,
      id,
      revision,
      timestamp,
      ordinal: entry.ordinal,
    });
  }
}

export class FetchRssTransport implements RssTransport {
  async request(input: RssTransportRequest): Promise<RssTransportResponse> {
    const response = await fetch(input.url, {
      method: "GET",
      headers: input.headers,
      redirect: "manual",
      signal: input.signal,
    });
    const declaredLength = Number(response.headers.get("content-length"));
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > input.maxResponseBytes
    ) {
      await response.body?.cancel();
      throw new SourceConnectorError("response-too-large", false);
    }
    const body = await readBoundedBody(response.body, input.maxResponseBytes);
    const headers: Record<string, string> = Object.create(null);
    for (const [name, value] of response.headers)
      headers[name.toLowerCase()] = value;
    const location = response.headers.get("location");
    return Object.freeze({
      status: response.status,
      headers: Object.freeze(headers),
      body,
      ...(location === null ? {} : { location }),
    });
  }
}

export function createRssConnectorDefinition(
  transport: RssTransport,
): ConnectorDefinition<RssConnectorSettings> {
  return defineConnector<RssConnectorSettings>({
    manifest,
    parseSettings,
    create: ({ instanceId, settings, context }) =>
      new RssFeedConnector(instanceId, settings, context, transport),
  });
}

export const connector = createRssConnectorDefinition(new FetchRssTransport());

function parseSettings(settings: ConnectorJsonObject): RssConnectorSettings {
  const allowed = [
    "feedUrl",
    "allowedHosts",
    "maxItems",
    "maxFeedPages",
    "maxResponseBytes",
    "requestTimeoutMs",
    "maxAttempts",
    "baseRetryDelayMs",
    "maxRetryAfterMs",
    "maxTrackedEntries",
  ];
  if (Object.keys(settings).some((key) => !allowed.includes(key)))
    invalidConfiguration();
  const feedUrl = requireAllowedUrl(requireString(settings["feedUrl"]), []);
  const rootHost = new URL(feedUrl).hostname.toLowerCase();
  const configuredHosts = settings["allowedHosts"] ?? [];
  if (!Array.isArray(configuredHosts) || configuredHosts.length > 16)
    invalidConfiguration();
  const allowedHosts = [
    ...new Set([rootHost, ...configuredHosts.map(requireHost)]),
  ].sort();
  const parsed = {
    feedUrl,
    allowedHosts,
    maxItems: optionalInteger(settings["maxItems"], DEFAULT_MAX_ITEMS, 1, 500),
    maxFeedPages: optionalInteger(
      settings["maxFeedPages"],
      DEFAULT_MAX_FEED_PAGES,
      1,
      10,
    ),
    maxResponseBytes: optionalInteger(
      settings["maxResponseBytes"],
      DEFAULT_MAX_RESPONSE_BYTES,
      1024,
      5_242_880,
    ),
    requestTimeoutMs: optionalInteger(
      settings["requestTimeoutMs"],
      DEFAULT_REQUEST_TIMEOUT_MS,
      500,
      120_000,
    ),
    maxAttempts: optionalInteger(
      settings["maxAttempts"],
      DEFAULT_MAX_ATTEMPTS,
      1,
      5,
    ),
    baseRetryDelayMs: optionalInteger(
      settings["baseRetryDelayMs"],
      DEFAULT_BASE_RETRY_DELAY_MS,
      0,
      10_000,
    ),
    maxRetryAfterMs: optionalInteger(
      settings["maxRetryAfterMs"],
      DEFAULT_MAX_RETRY_AFTER_MS,
      0,
      300_000,
    ),
    maxTrackedEntries: optionalInteger(
      settings["maxTrackedEntries"],
      DEFAULT_MAX_TRACKED_ENTRIES,
      1,
      2_000,
    ),
  };
  return deepFreeze(parsed) as RssConnectorSettings;
}

function parseCursor(
  cursor: ConnectorCursor | null,
  instanceId: string,
  maxTrackedEntries: number,
): ParsedCursor {
  if (cursor === null) {
    return {
      sequence: -1,
      position: Object.freeze({
        version: 1,
        seen: [],
        etag: null,
        lastModified: null,
        singlePage: false,
      }),
    };
  }
  const parsed = ConnectorCursorSchema.safeParse(cursor);
  if (!parsed.success || parsed.data.connectorId !== instanceId)
    invalidCursor();
  const position = parsed.data.position;
  if (
    position === null ||
    typeof position !== "object" ||
    Array.isArray(position)
  )
    invalidCursor();
  const record = position as ConnectorJsonObject;
  if (
    !hasOnlyKeys(record, [
      "version",
      "seen",
      "etag",
      "lastModified",
      "singlePage",
    ]) ||
    record["version"] !== 1
  )
    invalidCursor();
  const seenValue = record["seen"];
  if (!Array.isArray(seenValue) || seenValue.length > maxTrackedEntries)
    invalidCursor();
  const seen = seenValue.map((value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      invalidCursor();
    const item = value as ConnectorJsonObject;
    if (!hasOnlyKeys(item, ["id", "revision"])) invalidCursor();
    return Object.freeze({
      id: requireBoundedString(item["id"], 512, invalidCursor),
      revision: requireBoundedString(item["revision"], 512, invalidCursor),
    });
  });
  if (new Set(seen.map(({ id }) => id)).size !== seen.length) invalidCursor();
  const etag = nullableHeader(record["etag"]);
  const lastModified = nullableHeader(record["lastModified"]);
  if (typeof record["singlePage"] !== "boolean") invalidCursor();
  return {
    sequence: parsed.data.sequence,
    position: Object.freeze({
      version: 1,
      seen: Object.freeze(seen),
      etag,
      lastModified,
      singlePage: record["singlePage"],
    }),
  };
}

async function requestWithAbort(
  transport: RssTransport,
  input: Omit<RssTransportRequest, "signal">,
  cancellation: ConnectorCancellationSignal,
  timeoutMs: number,
): Promise<RssTransportResponse> {
  const controller = new AbortController();
  let finished = false;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const cancellationWait = cancellation.wait().then(() => {
    if (!finished) controller.abort();
  });
  void cancellationWait;
  try {
    const response = await transport.request({
      ...input,
      signal: controller.signal,
    });
    assertActive(cancellation);
    return response;
  } catch (error) {
    if (cancellation.cancelled)
      throw new SourceConnectorError("cancelled", false);
    if (error instanceof SourceConnectorError) throw error;
    throw error;
  } finally {
    finished = true;
    clearTimeout(timeout);
  }
}

async function readBoundedBody(
  stream: ReadableStream<Uint8Array> | null,
  maximum: number,
): Promise<Uint8Array> {
  if (stream === null) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      length += result.value.byteLength;
      if (length > maximum) {
        await reader.cancel();
        throw new SourceConnectorError("response-too-large", false);
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function mergeSeen(
  current: readonly NormalizedEntry[],
  previous: readonly SeenRevision[],
  maximum: number,
): readonly SeenRevision[] {
  const ordered = [...current]
    .sort(
      (left, right) =>
        right.timestamp.localeCompare(left.timestamp) ||
        left.ordinal - right.ordinal ||
        left.id.localeCompare(right.id, "en"),
    )
    .map(({ id, revision }) => ({ id, revision }));
  const ids = new Set(ordered.map(({ id }) => id));
  for (const item of previous) if (!ids.has(item.id)) ordered.push(item);
  return Object.freeze(
    ordered.slice(0, maximum).map((item) => Object.freeze({ ...item })),
  );
}

function assertUniqueEntries(entries: readonly NormalizedEntry[]): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) {
      throw new SourceConnectorError("response-invalid", false);
    }
    seen.add(entry.id);
  }
}

function requireAllowedUrl(
  value: string,
  allowedHosts: readonly string[],
): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return invalidConfiguration();
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    (parsed.port && parsed.port !== "443") ||
    !isPublicHostname(host) ||
    (allowedHosts.length > 0 && !allowedHosts.includes(host))
  ) {
    if (allowedHosts.length > 0)
      throw new SourceConnectorError("hostile-link", false);
    return invalidConfiguration();
  }
  parsed.hostname = host;
  return parsed.href;
}

function resolveContinuation(
  value: string,
  base: string,
  allowedHosts: readonly string[],
): string {
  let resolved: string;
  try {
    resolved = new URL(value, base).href;
  } catch {
    throw new SourceConnectorError("hostile-link", false);
  }
  return requireAllowedUrl(resolved, allowedHosts);
}

function isPublicHostname(host: string): boolean {
  return (
    host.length <= 253 &&
    host.includes(".") &&
    !host.endsWith(".local") &&
    host !== "localhost" &&
    host !== "169.254.169.254" &&
    !/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host) &&
    !host.includes(":") &&
    /^[a-z0-9.-]+$/u.test(host)
  );
}

function requireHost(value: ConnectorJsonValue): string {
  if (typeof value !== "string") return invalidConfiguration();
  const host = value.trim().toLowerCase();
  if (!isPublicHostname(host)) return invalidConfiguration();
  return host;
}

function classifyStatus(status: number): never {
  if (status === 401)
    throw new SourceConnectorError("authentication-failed", false);
  if (status === 403)
    throw new SourceConnectorError("permission-denied", false);
  throw new SourceConnectorError("response-invalid", false);
}

function retryAfter(
  value: string | undefined,
  now: Date,
  maximum: number,
): number {
  if (value === undefined) return maximum;
  const seconds = /^\d+$/u.test(value.trim())
    ? Number(value.trim())
    : Number.NaN;
  const raw = Number.isSafeInteger(seconds)
    ? seconds * 1_000
    : Math.max(0, Date.parse(value) - now.getTime());
  return Number.isFinite(raw)
    ? Math.min(maximum, Math.max(0, Math.trunc(raw)))
    : maximum;
}

function backoff(attempt: number, base: number): number {
  return Math.min(60_000, base * 2 ** attempt);
}

function laterTimestamp(left: string, right: string): string {
  return Date.parse(right) > Date.parse(left) ? right : left;
}

function headerTimestamp(headers: Readonly<Record<string, string>>): string {
  const value = headers["last-modified"] ?? headers["date"];
  if (value === undefined) return FALLBACK_TIMESTAMP;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds)
    ? new Date(milliseconds).toISOString()
    : FALLBACK_TIMESTAMP;
}

function boundedHeader(value: string | undefined): string | null {
  return value !== undefined && value.length > 0 && value.length <= 8_192
    ? value
    : null;
}

function nullableHeader(value: ConnectorJsonValue | undefined): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > 8_192)
    invalidCursor();
  return value;
}

function boundedText(value: string): string {
  return value.length <= MAX_TEXT_LENGTH
    ? value
    : value.slice(0, MAX_TEXT_LENGTH);
}

function optionalInteger(
  value: ConnectorJsonValue | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (
    !Number.isSafeInteger(value) ||
    Number(value) < minimum ||
    Number(value) > maximum
  )
    return invalidConfiguration();
  return Number(value);
}

function requireString(value: ConnectorJsonValue | undefined): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 8_192)
    return invalidConfiguration();
  return value;
}

function requireBoundedString(
  value: ConnectorJsonValue | undefined,
  maximum: number,
  failure: () => never,
): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum)
    return failure();
  return value;
}

function hasOnlyKeys(
  value: ConnectorJsonObject,
  allowed: readonly string[],
): boolean {
  const keys = Object.keys(value);
  return (
    keys.length === allowed.length && keys.every((key) => allowed.includes(key))
  );
}

function isRedirect(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

function invalidConfiguration(): never {
  throw new SourceConnectorError("configuration-invalid", false);
}

function invalidCursor(): never {
  throw new SourceConnectorError("cursor-invalid", false);
}

function assertActive(cancellation: ConnectorCancellationSignal): void {
  if (cancellation.cancelled)
    throw new SourceConnectorError("cancelled", false);
}

function canonical(value: ConnectorJsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Readonly<Record<string, ConnectorJsonValue>>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key] ?? null)}`)
    .join(",")}}`;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
