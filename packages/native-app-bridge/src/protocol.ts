import type { JsonValue } from "@memory-cortex/contracts";

import { isBoundedNativeJson } from "./wire-bounds.js";

export const NATIVE_APP_PROTOCOL_VERSION = 1 as const;
export const NATIVE_APP_PROTOCOL_NAME = "memory-cortex/native-app" as const;

export const NATIVE_APP_METHODS = Object.freeze([
  "hello",
  "spaces.open",
  "spaces.close",
  "system.summary",
  "activity.recent",
  "memory.list",
  "memory.search",
  "memory.detail",
  "review.pending",
  "memory.promote",
  "memory.correct",
  "memory.retract",
  "hygiene.propose",
  "hygiene.preview",
  "hygiene.commit",
] as const);

export type NativeAppMethod = (typeof NATIVE_APP_METHODS)[number];

export interface NativeAppRequest {
  readonly id: string;
  readonly version: typeof NATIVE_APP_PROTOCOL_VERSION;
  readonly method: NativeAppMethod;
  readonly spaceSession?: string;
  readonly params: Readonly<Record<string, JsonValue>>;
}

export type NativeAppErrorCode =
  | "conflict"
  | "handshake_required"
  | "internal"
  | "invalid_request"
  | "method_not_found"
  | "not_found"
  | "operation_not_supported"
  | "session_required"
  | "session_unavailable"
  | "stale_precondition"
  | "temporarily_unavailable";

export interface NativeAppError {
  readonly code: NativeAppErrorCode;
  readonly message: string;
  readonly retryable: boolean;
}

export interface NativeAppSuccessResponse {
  readonly id: string;
  readonly version: typeof NATIVE_APP_PROTOCOL_VERSION;
  readonly result: JsonValue;
}

export interface NativeAppFailureResponse {
  readonly id: string;
  readonly version: typeof NATIVE_APP_PROTOCOL_VERSION;
  readonly error: NativeAppError;
}

export type NativeAppResponse =
  NativeAppFailureResponse | NativeAppSuccessResponse;

export interface NativeAppMemoryChangedEvent {
  readonly version: typeof NATIVE_APP_PROTOCOL_VERSION;
  readonly event: "memory.changed";
  readonly spaceSession: string;
  readonly payload: JsonValue;
}

export interface NativeAppFatalEvent {
  readonly version: typeof NATIVE_APP_PROTOCOL_VERSION;
  readonly event: "protocol.fatal";
  readonly payload: {
    readonly code: "invalid_frame" | "output_failed";
  };
}

export type NativeAppEvent = NativeAppFatalEvent | NativeAppMemoryChangedEvent;

export interface NativeAppDispatch {
  readonly response: NativeAppResponse;
  readonly events: readonly NativeAppEvent[];
}

const ERROR_MESSAGES: Readonly<Record<NativeAppErrorCode, string>> =
  Object.freeze({
    conflict: "The request conflicts with current state",
    handshake_required: "Protocol negotiation is required",
    internal: "The native app operation failed",
    invalid_request: "The request is invalid",
    method_not_found: "The requested method is unavailable",
    not_found: "The requested resource is unavailable",
    operation_not_supported: "This operation is not supported safely",
    session_required: "An open space session is required",
    session_unavailable: "The space session is unavailable",
    stale_precondition: "The preview no longer matches current state",
    temporarily_unavailable:
      "The native app service is temporarily unavailable",
  });

export class NativeAppProtocolError extends Error {
  readonly code: NativeAppErrorCode;
  readonly retryable: boolean;

  constructor(code: NativeAppErrorCode, retryable = false) {
    super(ERROR_MESSAGES[code]);
    this.name = "NativeAppProtocolError";
    this.code = code;
    this.retryable = retryable;
  }
}

/** A raw frame that cannot be correlated is fatal; no response with a fake ID is sent. */
export class NativeAppUncorrelatableFrameError extends Error {
  constructor() {
    super("Uncorrelatable native app protocol frame");
    this.name = "NativeAppUncorrelatableFrameError";
  }
}

export function failure(
  id: string,
  code: NativeAppErrorCode,
  retryable = false,
): NativeAppFailureResponse {
  return Object.freeze({
    id,
    version: NATIVE_APP_PROTOCOL_VERSION,
    error: Object.freeze({ code, message: ERROR_MESSAGES[code], retryable }),
  });
}

export function success(
  id: string,
  result: JsonValue,
): NativeAppSuccessResponse {
  return Object.freeze({
    id,
    version: NATIVE_APP_PROTOCOL_VERSION,
    result,
  });
}

export function parseNativeAppRequest(value: unknown): NativeAppRequest {
  const item = record(value);
  const keys = Object.keys(item).sort();
  const hasSession = Object.prototype.hasOwnProperty.call(item, "spaceSession");
  const expected = hasSession
    ? ["id", "method", "params", "spaceSession", "version"]
    : ["id", "method", "params", "version"];
  if (keys.join("\u0000") !== expected.join("\u0000")) {
    throw new NativeAppProtocolError("invalid_request");
  }
  const id = item["id"];
  const method = item["method"];
  const params = item["params"];
  const spaceSession = item["spaceSession"];
  if (
    typeof id !== "string" ||
    id.length < 1 ||
    id.length > 128 ||
    !/^[A-Za-z0-9._:-]+$/u.test(id) ||
    item["version"] !== NATIVE_APP_PROTOCOL_VERSION ||
    typeof method !== "string" ||
    !recordOrNull(params) ||
    !isBoundedNativeJson(params) ||
    (spaceSession !== undefined &&
      (typeof spaceSession !== "string" ||
        !/^[A-Za-z0-9_-]{32,256}$/u.test(spaceSession)))
  ) {
    throw new NativeAppProtocolError("invalid_request");
  }
  if (!(NATIVE_APP_METHODS as readonly string[]).includes(method)) {
    throw new NativeAppProtocolError("method_not_found");
  }
  return Object.freeze({
    id,
    version: NATIVE_APP_PROTOCOL_VERSION,
    method: method as NativeAppMethod,
    ...(spaceSession === undefined ? {} : { spaceSession }),
    params: Object.freeze(params),
  });
}

function record(value: unknown): Record<string, unknown> {
  if (!recordOrNull(value)) throw new NativeAppProtocolError("invalid_request");
  return value;
}

function recordOrNull(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
