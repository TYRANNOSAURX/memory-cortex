import {
  DASHBOARD_PROTOCOL_VERSION,
  type DashboardBackup,
  type DashboardBootstrapResponse,
  type DashboardHealthComponent,
  type DashboardHealthStatus,
  type DashboardOverview,
  type DashboardProvenance,
  type DashboardSearchHit,
  type DashboardSearchResponse,
  type DashboardSource,
} from "./types.js";

const MAX_ARRAY_ITEMS = 100;

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("response_invalid");
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, index) => key !== expected[index])
  ) {
    throw new TypeError("response_invalid");
  }
}

function string(value: unknown, maximum = 2_048): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximum
  ) {
    throw new TypeError("response_invalid");
  }
  return value;
}

function nullableString(value: unknown, maximum = 2_048): string | null {
  return value === null ? null : string(value, maximum);
}

function finiteNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError("response_invalid");
  }
  return value;
}

function nonnegativeInteger(value: unknown): number {
  const number = finiteNumber(value);
  if (!Number.isInteger(number) || number < 0) {
    throw new TypeError("response_invalid");
  }
  return number;
}

function timestamp(value: unknown): string {
  const result = string(value, 64);
  if (Number.isNaN(Date.parse(result))) throw new TypeError("response_invalid");
  return result;
}

function status(value: unknown): DashboardHealthStatus {
  if (value !== "healthy" && value !== "degraded" && value !== "unavailable") {
    throw new TypeError("response_invalid");
  }
  return value;
}

function boundedArray<T>(
  value: unknown,
  parser: (item: unknown) => T,
  maximum = MAX_ARRAY_ITEMS,
): readonly T[] {
  if (!Array.isArray(value) || value.length > maximum) {
    throw new TypeError("response_invalid");
  }
  return Object.freeze(value.map(parser));
}

function healthComponent(value: unknown): DashboardHealthComponent {
  const item = record(value);
  exactKeys(item, ["name", "status", "code"]);
  return Object.freeze({
    name: string(item["name"], 128),
    status: status(item["status"]),
    code: string(item["code"], 128),
  });
}

function source(value: unknown): DashboardSource {
  const item = record(value);
  exactKeys(item, ["name", "type", "lastSyncAt", "documentCount", "status"]);
  return Object.freeze({
    name: string(item["name"], 256),
    type: string(item["type"], 128),
    lastSyncAt:
      item["lastSyncAt"] === null ? null : timestamp(item["lastSyncAt"]),
    documentCount: nonnegativeInteger(item["documentCount"]),
    status: status(item["status"]),
  });
}

function backup(value: unknown): DashboardBackup {
  const item = record(value);
  exactKeys(item, [
    "createdAt",
    "snapshotId",
    "chainHeight",
    "storedBytes",
    "verified",
  ]);
  if (typeof item["verified"] !== "boolean") {
    throw new TypeError("response_invalid");
  }
  return Object.freeze({
    createdAt: timestamp(item["createdAt"]),
    snapshotId: string(item["snapshotId"], 256),
    chainHeight: nonnegativeInteger(item["chainHeight"]),
    storedBytes: nonnegativeInteger(item["storedBytes"]),
    verified: item["verified"],
  });
}

function overview(value: unknown): DashboardOverview {
  const item = record(value);
  exactKeys(item, [
    "updatedAt",
    "status",
    "chain",
    "components",
    "sources",
    "backups",
  ]);
  const chain = record(item["chain"]);
  exactKeys(chain, ["sequence", "head"]);
  return Object.freeze({
    updatedAt: timestamp(item["updatedAt"]),
    status: status(item["status"]),
    chain: Object.freeze({
      sequence: nonnegativeInteger(chain["sequence"]),
      head: nullableString(chain["head"], 256),
    }),
    components: boundedArray(item["components"], healthComponent, 32),
    sources: boundedArray(item["sources"], source, 100),
    backups: boundedArray(item["backups"], backup, 20),
  });
}

function provenance(value: unknown): DashboardProvenance {
  const item = record(value);
  exactKeys(item, [
    "kind",
    "sourceId",
    "documentId",
    "factOrChunkId",
    "observedAt",
    "hash",
  ]);
  const kind = item["kind"];
  if (
    kind !== "interactive" &&
    kind !== "session" &&
    kind !== "connector" &&
    kind !== "promotion"
  ) {
    throw new TypeError("response_invalid");
  }
  return Object.freeze({
    kind,
    sourceId: string(item["sourceId"], 512),
    documentId: string(item["documentId"], 512),
    factOrChunkId: nullableString(item["factOrChunkId"], 512),
    observedAt: timestamp(item["observedAt"]),
    hash: nullableString(item["hash"], 512),
  });
}

function hit(value: unknown): DashboardSearchHit {
  const item = record(value);
  exactKeys(item, [
    "title",
    "excerpt",
    "score",
    "source",
    "documentId",
    "provenance",
  ]);
  return Object.freeze({
    title: nullableString(item["title"], 512),
    excerpt: string(item["excerpt"], 8_192),
    score: finiteNumber(item["score"]),
    source: string(item["source"], 256),
    documentId: string(item["documentId"], 512),
    provenance: boundedArray(item["provenance"], provenance, 32),
  });
}

export function parseDashboardBootstrap(
  value: unknown,
): DashboardBootstrapResponse {
  const item = record(value);
  exactKeys(item, ["protocolVersion", "csrfToken", "space", "overview"]);
  if (item["protocolVersion"] !== DASHBOARD_PROTOCOL_VERSION) {
    throw new TypeError("response_invalid");
  }
  const space = record(item["space"]);
  exactKeys(space, ["displayName"]);
  return Object.freeze({
    protocolVersion: DASHBOARD_PROTOCOL_VERSION,
    csrfToken: string(item["csrfToken"], 256),
    space: Object.freeze({ displayName: string(space["displayName"], 256) }),
    overview: overview(item["overview"]),
  });
}

export function parseDashboardSearch(value: unknown): DashboardSearchResponse {
  const item = record(value);
  exactKeys(item, [
    "protocolVersion",
    "exact",
    "semantic",
    "partial",
    "warnings",
  ]);
  if (
    item["protocolVersion"] !== DASHBOARD_PROTOCOL_VERSION ||
    typeof item["partial"] !== "boolean"
  ) {
    throw new TypeError("response_invalid");
  }
  return Object.freeze({
    protocolVersion: DASHBOARD_PROTOCOL_VERSION,
    exact: boundedArray(item["exact"], hit, 20),
    semantic: boundedArray(item["semantic"], hit, 20),
    partial: item["partial"],
    warnings: boundedArray(
      item["warnings"],
      (warning) => string(warning, 256),
      20,
    ),
  });
}
