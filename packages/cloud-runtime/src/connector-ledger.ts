import {
  LedgerCommandEnvelopeSchema,
  LedgerCommandResultSchema,
  type JsonValue,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type SpaceContext,
} from "@memory-cortex/contracts";
import {
  scrubMetadata,
  scrubText,
  type ScrubScope,
  type SourceMetadata,
} from "@memory-cortex/core";

import {
  composeSpaceRuntime,
  type CloudRuntimeCompositionEnvironment,
  type ComposedSpaceRuntime,
} from "./compose.js";

export const CONNECTOR_LEDGER_PATH = "/connectors/v1/ledger";
export const MAX_CONNECTOR_LEDGER_REQUEST_BYTES = 4 * 1_024 * 1_024;
export const MAX_CONNECTOR_LEDGER_RESPONSE_BYTES = 64 * 1_024;

export type ConnectorLedgerSubmissionErrorCode =
  | "connector-ledger-forbidden"
  | "connector-ledger-invalid"
  | "connector-ledger-source-rejected"
  | "connector-ledger-submit-failed";

const ERROR_MESSAGES: Readonly<
  Record<ConnectorLedgerSubmissionErrorCode, string>
> = Object.freeze({
  "connector-ledger-forbidden": "Connector ledger submission is forbidden",
  "connector-ledger-invalid": "Connector ledger submission is invalid",
  "connector-ledger-source-rejected":
    "Connector ledger source content was rejected",
  "connector-ledger-submit-failed": "Connector ledger submission failed",
});

export class ConnectorLedgerSubmissionError extends Error {
  readonly code: ConnectorLedgerSubmissionErrorCode;
  readonly status: number;

  constructor(code: ConnectorLedgerSubmissionErrorCode, status: number) {
    super(ERROR_MESSAGES[code]);
    this.name = "ConnectorLedgerSubmissionError";
    this.code = code;
    this.status = status;
    this.stack = `${this.name}: ${this.message}`;
    Object.freeze(this);
  }
}

export interface ConnectorLedgerSubmissionOptions {
  readonly compose?: (
    environment: CloudRuntimeCompositionEnvironment,
    space: SpaceContext,
  ) => Pick<ComposedSpaceRuntime, "writer">;
}

export async function executeConnectorLedgerSubmission(
  environment: CloudRuntimeCompositionEnvironment,
  space: SpaceContext,
  input: unknown,
  options: ConnectorLedgerSubmissionOptions = {},
): Promise<LedgerCommandResult> {
  assertConnectorSpace(space);
  const envelope = parseSubmission(input);
  assertSourceScrubbed(envelope);

  try {
    const runtime = (options.compose ?? composeSpaceRuntime)(
      environment,
      space,
    );
    return LedgerCommandResultSchema.parse(
      await runtime.writer.submit(space, envelope),
    );
  } catch (error) {
    if (error instanceof ConnectorLedgerSubmissionError) throw error;
    if (isRateLimitFailure(error)) throw error;
    throw new ConnectorLedgerSubmissionError(
      "connector-ledger-submit-failed",
      500,
    );
  }
}

function isRateLimitFailure(error: unknown): boolean {
  return (
    isRecord(error) &&
    isRecord(error["error"]) &&
    error["error"]["code"] === "rate_limited"
  );
}

export function connectorLedgerResultResponse(
  rawResult: LedgerCommandResult,
): Response {
  let body: string;
  try {
    const result = LedgerCommandResultSchema.parse(rawResult);
    body = JSON.stringify({
      format: "memory-cortex/connector-ledger-result",
      version: 1,
      result,
    });
  } catch {
    throw new ConnectorLedgerSubmissionError(
      "connector-ledger-submit-failed",
      500,
    );
  }
  if (
    new TextEncoder().encode(body).byteLength >
    MAX_CONNECTOR_LEDGER_RESPONSE_BYTES
  ) {
    throw new ConnectorLedgerSubmissionError(
      "connector-ledger-submit-failed",
      500,
    );
  }
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

function parseSubmission(input: unknown): LedgerCommandEnvelope {
  if (
    !isRecord(input) ||
    !hasExactKeys(input, ["format", "version", "envelope"]) ||
    input["format"] !== "memory-cortex/connector-ledger" ||
    input["version"] !== 1
  ) {
    throw new ConnectorLedgerSubmissionError("connector-ledger-invalid", 400);
  }
  const parsed = LedgerCommandEnvelopeSchema.safeParse(input["envelope"]);
  if (!parsed.success || parsed.data.command.type !== "ingest-source-page") {
    throw new ConnectorLedgerSubmissionError("connector-ledger-invalid", 400);
  }
  return parsed.data;
}

function assertConnectorSpace(space: SpaceContext): void {
  if (
    space.authority !== "connector" ||
    !space.capabilities.has("memory:write") ||
    !space.capabilities.has("source:manage")
  ) {
    throw new ConnectorLedgerSubmissionError("connector-ledger-forbidden", 403);
  }
}

function assertSourceScrubbed(envelope: LedgerCommandEnvelope): void {
  if (envelope.command.type !== "ingest-source-page") {
    throw new ConnectorLedgerSubmissionError("connector-ledger-invalid", 400);
  }
  const { command } = envelope;
  assertTextHasNoFindings(command.connectorInstanceId, "source-id");
  const checkpoint = command.commit.candidateCheckpoint;
  assertTextHasNoFindings(checkpoint.connectorId, "source-id");
  assertTextHasNoFindings(checkpoint.cursor.connectorId, "source-id");
  assertStructuredHash(checkpoint.pageId, "page:");
  assertCheckpointPosition(checkpoint.cursor.position);
  for (const change of command.commit.changes) {
    if (change.type === "delete") {
      assertStructuredHash(change.externalId, "source:");
      assertStructuredHash(change.revision, "revision:");
      continue;
    }
    if (change.type === "quarantined") {
      assertStructuredHash(
        change.externalId,
        change.reasonCode === "malformed-source"
          ? "malformed-source:"
          : "source:",
      );
      assertStructuredHash(
        change.revision,
        change.reasonCode === "malformed-source"
          ? "malformed-revision:"
          : "revision:",
      );
      continue;
    }
    assertStructuredHash(change.manifest.externalId, "source:");
    assertTextHasNoFindings(change.manifest.source, "source-id");
    assertStructuredHash(change.manifest.revision, "revision:");
    assertSha256(change.manifest.contentHash);
    assertMetadataHasNoFindings(change.manifest.metadata);
    for (const chunkId of change.manifest.chunkIds) assertChunkId(chunkId);
    for (const chunk of change.chunks) {
      assertChunkId(chunk.chunkId);
      assertSha256(chunk.contentHash);
      assertTextHasNoFindings(chunk.storedText, "body");
      assertTextHasNoFindings(chunk.embeddingText, "context");
      assertJsonHasNoFindings(chunk.location, "metadata");
      assertMetadataHasNoFindings(chunk.metadata);
    }
  }
}

function assertTextHasNoFindings(value: string, scope: ScrubScope): void {
  const result = scrubText(value, scope);
  if (result.quarantined || result.findings.length > 0) {
    throw new ConnectorLedgerSubmissionError(
      "connector-ledger-source-rejected",
      422,
    );
  }
}

function assertJsonHasNoFindings(value: JsonValue, key: string): void {
  assertMetadataHasNoFindings({ [key]: value });
}

function assertCheckpointPosition(value: JsonValue): void {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["digest"]) ||
    typeof value["digest"] !== "string"
  ) {
    throwSourceRejected();
  }
  assertSha256(value["digest"]);
}

function assertStructuredHash(value: string, prefix: string): void {
  if (!value.startsWith(prefix)) throwSourceRejected();
  assertSha256(value.slice(prefix.length));
}

function assertSha256(value: string): void {
  if (!/^sha256:[0-9a-f]{64}$/u.test(value)) throwSourceRejected();
}

function assertChunkId(value: string): void {
  if (!/^chunk-sha256-[0-9a-f]{57}(?:~[1-9]\d*)?$/u.test(value))
    throwSourceRejected();
}

function throwSourceRejected(): never {
  throw new ConnectorLedgerSubmissionError(
    "connector-ledger-source-rejected",
    422,
  );
}

function assertMetadataHasNoFindings(
  value: Readonly<Record<string, JsonValue>>,
): void {
  let result;
  try {
    result = scrubMetadata(value as SourceMetadata);
  } catch {
    throw new ConnectorLedgerSubmissionError(
      "connector-ledger-source-rejected",
      422,
    );
  }
  if (result.quarantined || result.findings.length > 0) {
    throw new ConnectorLedgerSubmissionError(
      "connector-ledger-source-rejected",
      422,
    );
  }
}

function hasExactKeys(
  value: Readonly<Record<string, unknown>>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const sorted = [...expected].sort();
  return (
    actual.length === sorted.length &&
    sorted.every((key, index) => actual[index] === key)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
