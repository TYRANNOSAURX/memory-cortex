import {
  DASHBOARD_PROTOCOL_VERSION,
  type DashboardBootstrapResponse,
  type DashboardErrorCode,
  type DashboardSearchResponse,
} from "./types.js";
import { parseDashboardBootstrap, parseDashboardSearch } from "./validation.js";

const BOOTSTRAP_PATH = "/dashboard/v1/bootstrap";
const SEARCH_PATH = "/dashboard/v1/search";
const MAX_RESPONSE_BYTES = 262_144;

const ERROR_CODES = new Set<DashboardErrorCode>([
  "authentication_required",
  "dashboard_forbidden",
  "dashboard_unavailable",
  "invalid_content_type",
  "invalid_csrf",
  "invalid_origin",
  "invalid_request",
  "method_not_allowed",
  "not_found",
  "response_invalid",
]);

export class DashboardClientError extends Error {
  readonly code: DashboardErrorCode;
  readonly status: number;

  constructor(code: DashboardErrorCode, status: number) {
    super(code);
    this.name = "DashboardClientError";
    this.code = code;
    this.status = status;
  }
}

async function boundedBody(response: Response): Promise<Uint8Array> {
  const declaredLength = response.headers.get("content-length");
  if (
    declaredLength !== null &&
    (!/^\d+$/.test(declaredLength) ||
      Number(declaredLength) > MAX_RESPONSE_BYTES)
  ) {
    throw new DashboardClientError("response_invalid", response.status);
  }
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new DashboardClientError("response_invalid", response.status);
    }
    chunks.push(value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function responseJson(response: Response): Promise<unknown> {
  const bytes = await boundedBody(response);
  if (bytes.byteLength === 0) {
    throw new DashboardClientError("response_invalid", response.status);
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    if (error instanceof DashboardClientError) throw error;
    throw new DashboardClientError("response_invalid", response.status);
  }
}

function errorCode(value: unknown): DashboardErrorCode {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "dashboard_unavailable";
  }
  const item = value as Record<string, unknown>;
  const error = item["error"];
  if (typeof error !== "object" || error === null || Array.isArray(error)) {
    return "dashboard_unavailable";
  }
  const code = (error as Record<string, unknown>)["code"];
  return typeof code === "string" && ERROR_CODES.has(code as DashboardErrorCode)
    ? (code as DashboardErrorCode)
    : "dashboard_unavailable";
}

async function requireOkay(response: Response): Promise<unknown> {
  const value = await responseJson(response);
  if (!response.ok) {
    throw new DashboardClientError(errorCode(value), response.status);
  }
  return value;
}

export class DashboardClient {
  readonly #fetch: typeof fetch;
  #csrfToken: string | null = null;

  constructor(fetchImplementation: typeof fetch = globalThis.fetch) {
    // Browser-native fetch is an exotic host function in some engines and
    // throws "Illegal invocation" when called as an object method. Bind it to
    // the global fetch realm while still allowing a deterministic test double.
    this.#fetch = fetchImplementation.bind(globalThis);
  }

  async bootstrap(signal?: AbortSignal): Promise<DashboardBootstrapResponse> {
    const response = await this.#fetch(BOOTSTRAP_PATH, {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      ...(signal === undefined ? {} : { signal }),
    });
    try {
      const result = parseDashboardBootstrap(await requireOkay(response));
      this.#csrfToken = result.csrfToken;
      return result;
    } catch (error) {
      if (error instanceof DashboardClientError) throw error;
      throw new DashboardClientError("response_invalid", response.status);
    }
  }

  async search(
    query: string,
    limit = 10,
    signal?: AbortSignal,
  ): Promise<DashboardSearchResponse> {
    if (this.#csrfToken === null) {
      throw new DashboardClientError("authentication_required", 401);
    }
    const response = await this.#fetch(SEARCH_PATH, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json; charset=utf-8",
        "X-Memory-Cortex-CSRF": this.#csrfToken,
      },
      body: JSON.stringify({
        protocolVersion: DASHBOARD_PROTOCOL_VERSION,
        query,
        limit,
      }),
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      ...(signal === undefined ? {} : { signal }),
    });
    try {
      return parseDashboardSearch(await requireOkay(response));
    } catch (error) {
      if (error instanceof DashboardClientError) throw error;
      throw new DashboardClientError("response_invalid", response.status);
    }
  }
}
