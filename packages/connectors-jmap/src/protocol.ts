import {
  isJmapId,
  validateApprovedEndpoint,
  type NormalizedJmapConfig,
} from "./config.js";
import { jmapError } from "./errors.js";

export const JMAP_CORE_CAPABILITY = "urn:ietf:params:jmap:core";
export const JMAP_MAIL_CAPABILITY = "urn:ietf:params:jmap:mail";

export interface JmapSession {
  readonly apiUrl: string;
  readonly sessionState: string;
  readonly maxSizeRequest: number;
  readonly maxObjectsInGet: number;
}

export interface EmailQueryResult {
  readonly queryState: string;
  readonly canCalculateChanges: boolean;
  readonly position: number;
  readonly ids: readonly string[];
  readonly total: number;
}

export interface EmailChangesResult {
  readonly oldState: string;
  readonly newState: string;
  readonly hasMoreChanges: boolean;
  readonly created: readonly string[];
  readonly updated: readonly string[];
  readonly destroyed: readonly string[];
}

export interface EmailGetResult {
  readonly state: string;
  readonly list: readonly Readonly<Record<string, unknown>>[];
  readonly notFound: readonly string[];
}

const EMAIL_PROPERTIES = Object.freeze([
  "id",
  "threadId",
  "mailboxIds",
  "keywords",
  "receivedAt",
  "sentAt",
  "from",
  "to",
  "cc",
  "bcc",
  "subject",
  "preview",
  "hasAttachment",
  "textBody",
  "bodyValues",
]);

export function parseJmapSession(
  value: unknown,
  config: NormalizedJmapConfig,
): JmapSession {
  if (!isRecord(value)) throw jmapError("response-invalid", false);
  const capabilities = value["capabilities"];
  const accounts = value["accounts"];
  const state = value["state"];
  if (
    !isRecord(capabilities) ||
    !isRecord(capabilities[JMAP_CORE_CAPABILITY]) ||
    !isRecord(capabilities[JMAP_MAIL_CAPABILITY]) ||
    !isRecord(accounts) ||
    Object.keys(accounts).length > 10_000 ||
    !boundedString(state, 1, 4_096)
  ) {
    throw jmapError("response-invalid", false);
  }

  const core = capabilities[JMAP_CORE_CAPABILITY];
  const maxSizeUpload = unsignedInteger(core["maxSizeUpload"]);
  const maxConcurrentUpload = positiveInteger(core["maxConcurrentUpload"]);
  const maxSizeRequest = positiveInteger(core["maxSizeRequest"]);
  const maxConcurrentRequests = positiveInteger(core["maxConcurrentRequests"]);
  const maxCallsInRequest = positiveInteger(core["maxCallsInRequest"]);
  const maxObjectsInGet = positiveInteger(core["maxObjectsInGet"]);
  const maxObjectsInSet = positiveInteger(core["maxObjectsInSet"]);
  const collationAlgorithms = core["collationAlgorithms"];
  if (
    maxSizeUpload === null ||
    maxConcurrentUpload === null ||
    maxSizeRequest === null ||
    maxConcurrentRequests === null ||
    maxCallsInRequest === null ||
    maxCallsInRequest < 1 ||
    maxObjectsInGet === null ||
    maxObjectsInSet === null ||
    !stringArray(collationAlgorithms, 1_000, 255)
  ) {
    throw jmapError("response-invalid", false);
  }

  const account = accounts[config.accountId];
  if (!isRecord(account)) throw jmapError("permission-denied", false);
  const accountCapabilities = account["accountCapabilities"];
  const mailAccountCapability = isRecord(accountCapabilities)
    ? accountCapabilities[JMAP_MAIL_CAPABILITY]
    : undefined;
  if (
    !boundedString(account["name"], 0, 4_096) ||
    typeof account["isPersonal"] !== "boolean" ||
    typeof account["isReadOnly"] !== "boolean" ||
    !isRecord(accountCapabilities) ||
    !isRecord(mailAccountCapability) ||
    !validMailAccountCapability(mailAccountCapability)
  ) {
    throw jmapError("permission-denied", false);
  }

  const apiUrlValue = value["apiUrl"];
  if (!boundedString(apiUrlValue, 1, 8_192)) {
    throw jmapError("response-invalid", false);
  }
  const apiUrl = validateApprovedEndpoint(apiUrlValue, config);
  return Object.freeze({
    apiUrl,
    sessionState: state,
    maxSizeRequest,
    maxObjectsInGet,
  });
}

export function initialStateRequest(
  config: NormalizedJmapConfig,
  maximumBytes: number,
): string {
  return methodRequest(
    "Email/get",
    Object.freeze({
      accountId: config.accountId,
      properties: Object.freeze(["id"]),
      ids: Object.freeze([]),
    }),
    "initial-state",
    maximumBytes,
  );
}

export function emailQueryRequest(
  config: NormalizedJmapConfig,
  position: number,
  maximumBytes: number,
): string {
  return methodRequest(
    "Email/query",
    Object.freeze({
      accountId: config.accountId,
      filter: Object.freeze({ inMailbox: config.mailboxId }),
      position,
      limit: config.queryPageSize,
      calculateTotal: true,
    }),
    "email-query",
    maximumBytes,
  );
}

export function emailChangesRequest(
  config: NormalizedJmapConfig,
  sinceState: string,
  maximumBytes: number,
): string {
  return methodRequest(
    "Email/changes",
    Object.freeze({
      accountId: config.accountId,
      sinceState,
      maxChanges: config.queryPageSize,
    }),
    "email-changes",
    maximumBytes,
  );
}

export function emailGetRequest(
  config: NormalizedJmapConfig,
  ids: readonly string[],
  callId: string,
  maximumBytes: number,
): string {
  return methodRequest(
    "Email/get",
    Object.freeze({
      accountId: config.accountId,
      ids: Object.freeze([...ids]),
      properties: EMAIL_PROPERTIES,
      bodyProperties: Object.freeze(["partId", "type"]),
      fetchTextBodyValues: true,
      fetchHTMLBodyValues: false,
      fetchAllBodyValues: false,
      maxBodyValueBytes: config.maxBodyChars,
    }),
    callId,
    maximumBytes,
  );
}

export function parseInitialState(
  value: unknown,
  config: NormalizedJmapConfig,
): string {
  return parseEmailGet(value, config, [], "initial-state").state;
}

export function parseEmailQuery(
  value: unknown,
  config: NormalizedJmapConfig,
  requestedPosition: number,
  expectedQueryState: string | null,
  expectedTotal: number | null,
): EmailQueryResult {
  const result = methodArguments(value, "Email/query", "email-query");
  assertAccount(result, config.accountId);
  const queryState = result["queryState"];
  const canCalculateChanges = result["canCalculateChanges"];
  const position = unsignedInteger(result["position"]);
  const total = unsignedInteger(result["total"]);
  const ids = idArray(result["ids"], config.queryPageSize);
  if (
    !boundedString(queryState, 1, 4_096) ||
    typeof canCalculateChanges !== "boolean" ||
    position === null ||
    position !== requestedPosition ||
    total === null ||
    total > config.maxInitialItems ||
    position > total ||
    position + ids.length > total ||
    (position < total && ids.length === 0)
  ) {
    throw jmapError("response-invalid", false);
  }
  if (expectedQueryState !== null && queryState !== expectedQueryState) {
    throw jmapError("cursor-expired", false);
  }
  if (expectedTotal !== null && total !== expectedTotal) {
    throw jmapError("cursor-expired", false);
  }
  return Object.freeze({
    queryState,
    canCalculateChanges,
    position,
    ids,
    total,
  });
}

export function parseEmailChanges(
  value: unknown,
  config: NormalizedJmapConfig,
  sinceState: string,
): EmailChangesResult {
  const result = methodArguments(value, "Email/changes", "email-changes");
  assertAccount(result, config.accountId);
  const oldState = result["oldState"];
  const newState = result["newState"];
  const hasMoreChanges = result["hasMoreChanges"];
  const created = sortedIds(result["created"], config.queryPageSize);
  const updated = sortedIds(result["updated"], config.queryPageSize);
  const destroyed = sortedIds(result["destroyed"], config.queryPageSize);
  const combined = [...created, ...updated, ...destroyed];
  if (
    oldState !== sinceState ||
    !boundedString(newState, 1, 4_096) ||
    typeof hasMoreChanges !== "boolean" ||
    combined.length > config.queryPageSize ||
    ((hasMoreChanges || combined.length > 0) && newState === oldState)
  ) {
    throw jmapError("response-invalid", false);
  }
  return Object.freeze({
    oldState,
    newState,
    hasMoreChanges,
    created,
    updated,
    destroyed,
  });
}

export function parseEmailGet(
  value: unknown,
  config: NormalizedJmapConfig,
  requestedIds: readonly string[],
  callId: string,
): EmailGetResult {
  const result = methodArguments(value, "Email/get", callId);
  assertAccount(result, config.accountId);
  const state = result["state"];
  const list = result["list"];
  const notFound = idArray(result["notFound"], requestedIds.length);
  if (
    !boundedString(state, 1, 4_096) ||
    !Array.isArray(list) ||
    list.length > requestedIds.length ||
    list.some((item) => !isRecord(item))
  ) {
    throw jmapError("response-invalid", false);
  }
  const expected = new Set(requestedIds);
  const returnedIds: string[] = [];
  for (const item of list as Readonly<Record<string, unknown>>[]) {
    const id = item["id"];
    if (!isJmapId(id) || !expected.has(id)) {
      throw jmapError("response-invalid", false);
    }
    returnedIds.push(id);
  }
  const accounted = [...returnedIds, ...notFound];
  if (
    new Set(requestedIds).size !== requestedIds.length ||
    new Set(accounted).size !== accounted.length ||
    accounted.length !== requestedIds.length ||
    accounted.some((id) => !expected.has(id))
  ) {
    throw jmapError("response-invalid", false);
  }
  return Object.freeze({
    state,
    list: Object.freeze([...(list as Readonly<Record<string, unknown>>[])]),
    notFound,
  });
}

function methodRequest(
  name: string,
  argumentsValue: Readonly<Record<string, unknown>>,
  callId: string,
  maximumBytes: number,
): string {
  let body: string;
  try {
    body = JSON.stringify({
      using: [JMAP_CORE_CAPABILITY, JMAP_MAIL_CAPABILITY],
      methodCalls: [[name, argumentsValue, callId]],
    });
  } catch {
    throw jmapError("response-invalid", false);
  }
  if (
    !Number.isSafeInteger(maximumBytes) ||
    maximumBytes < 1 ||
    new TextEncoder().encode(body).byteLength > maximumBytes ||
    body.length > 2_000_000
  ) {
    throw jmapError("response-too-large", false);
  }
  return body;
}

function methodArguments(
  value: unknown,
  expectedName: string,
  expectedCallId: string,
): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) throw jmapError("response-invalid", false);
  const methodResponses = value["methodResponses"];
  if (
    !boundedString(value["sessionState"], 1, 4_096) ||
    !Array.isArray(methodResponses) ||
    methodResponses.length !== 1
  ) {
    throw jmapError("response-invalid", false);
  }
  const tuple = methodResponses[0];
  if (
    !Array.isArray(tuple) ||
    tuple.length !== 3 ||
    tuple[2] !== expectedCallId ||
    !isRecord(tuple[1])
  ) {
    throw jmapError("response-invalid", false);
  }
  if (tuple[0] === "error") throwMethodError(tuple[1]);
  if (tuple[0] !== expectedName) throw jmapError("response-invalid", false);
  return tuple[1];
}

function throwMethodError(value: Readonly<Record<string, unknown>>): never {
  const type = value["type"];
  if (!boundedString(type, 1, 128)) {
    throw jmapError("response-invalid", false);
  }
  if (
    type === "cannotCalculateChanges" ||
    type === "stateMismatch" ||
    type === "anchorNotFound"
  ) {
    throw jmapError("cursor-expired", false);
  }
  if (
    type === "forbidden" ||
    type === "accountNotFound" ||
    type === "accountNotSupportedByMethod" ||
    type === "accountReadOnly"
  ) {
    throw jmapError("permission-denied", false);
  }
  if (type === "rateLimit") throw jmapError("throttled", true, 1_000);
  if (type === "serverUnavailable") {
    throw jmapError("provider-unavailable");
  }
  if (type === "serverFail" || type === "serverPartialFail") {
    throw jmapError("provider-unavailable", false);
  }
  if (type === "requestTooLarge" || type === "tooManyChanges") {
    throw jmapError("response-too-large", false);
  }
  throw jmapError("response-invalid", false);
}

function assertAccount(
  value: Readonly<Record<string, unknown>>,
  accountId: string,
): void {
  if (value["accountId"] !== accountId) {
    throw jmapError("response-invalid", false);
  }
}

function idArray(value: unknown, maximum: number): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length > maximum ||
    value.some((id) => !isJmapId(id))
  ) {
    throw jmapError("response-invalid", false);
  }
  const result = value as string[];
  if (new Set(result).size !== result.length) {
    throw jmapError("response-invalid", false);
  }
  return Object.freeze([...result]);
}

function sortedIds(value: unknown, maximum: number): readonly string[] {
  return Object.freeze([...idArray(value, maximum)].sort());
}

function validMailAccountCapability(
  value: Readonly<Record<string, unknown>>,
): boolean {
  const maxMailboxesPerEmail = value["maxMailboxesPerEmail"];
  const maxMailboxDepth = value["maxMailboxDepth"];
  return (
    (maxMailboxesPerEmail === null ||
      positiveInteger(maxMailboxesPerEmail) !== null) &&
    (maxMailboxDepth === null || unsignedInteger(maxMailboxDepth) !== null) &&
    Number.isSafeInteger(value["maxSizeMailboxName"]) &&
    Number(value["maxSizeMailboxName"]) >= 100 &&
    unsignedInteger(value["maxSizeAttachmentsPerEmail"]) !== null &&
    stringArray(value["emailQuerySortOptions"], 1_000, 255) &&
    typeof value["mayCreateTopLevelMailbox"] === "boolean"
  );
}

function stringArray(
  value: unknown,
  maximumItems: number,
  maximumItemLength: number,
): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length <= maximumItems &&
    value.every((item) => boundedString(item, 1, maximumItemLength))
  );
}

function positiveInteger(value: unknown): number | null {
  return Number.isSafeInteger(value) && Number(value) > 0
    ? Number(value)
    : null;
}

function unsignedInteger(value: unknown): number | null {
  return Number.isSafeInteger(value) && Number(value) >= 0
    ? Number(value)
    : null;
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
