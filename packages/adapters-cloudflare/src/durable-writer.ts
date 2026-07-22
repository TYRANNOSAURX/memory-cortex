import {
  LedgerCommandEnvelopeSchema,
  LedgerCommandResultSchema,
  assertSpaceContext,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type LedgerTransaction,
  type SingleWriter,
  type SpaceContext,
} from "@memory-cortex/contracts";

import type { D1DatabaseLike } from "./cloudflare-types.js";
import {
  DurableAdapterError,
  opaqueSpaceObjectName,
  parseStrictObject,
  parseWireJson,
  stableOperationFailure,
  type DurableObjectNamespaceLike,
} from "./durable-routing.js";

const WRITER_WIRE_FORMAT = "memory-cortex/durable-writer";
const WRITER_WIRE_VERSION = 1;

export interface DurableWriterStubLike {
  submitSerialized(request: string): Promise<string>;
}

/**
 * Resolves the immutable space binding from trusted platform state (for
 * example a provisioned D1 mapping keyed by the Durable Object ID). It is
 * deliberately not an RPC argument.
 */
export interface DurableSpaceBindingResolver {
  resolve(
    envelope: LedgerCommandEnvelope,
    attestationId: string,
  ): Promise<SpaceContext>;
}

/**
 * Trusted pre-RPC seam for binding an exact envelope to its authenticated
 * ambient context. A production implementation should persist an expiring,
 * single-use attestation keyed by the opaque object name plus envelope hash;
 * the DO resolver consumes that attestation. Raw identity is never an RPC
 * field.
 */
export interface DurableWriterContextAttestor {
  attest(
    objectName: string,
    space: SpaceContext,
    envelope: LedgerCommandEnvelope,
  ): Promise<string>;
}

export interface DurableWriterLedgerRunner {
  submit(
    space: SpaceContext,
    envelope: LedgerCommandEnvelope,
  ): Promise<LedgerCommandResult>;
}

export interface D1LedgerTransactionRunnerLike {
  transact(
    database: D1DatabaseLike,
    space: SpaceContext,
    operation: LedgerTransaction,
  ): Promise<LedgerCommandResult>;
}

/** Binds the existing D1 transaction runner without reimplementing idempotency. */
export function createD1DurableWriterRunner(
  database: D1DatabaseLike,
  transactionRunner: D1LedgerTransactionRunnerLike,
): DurableWriterLedgerRunner {
  return Object.freeze({
    async submit(
      space: SpaceContext,
      envelope: LedgerCommandEnvelope,
    ): Promise<LedgerCommandResult> {
      assertSpaceContext(space);
      const operation: LedgerTransaction = {
        type: "apply-command",
        envelope,
      };
      return LedgerCommandResultSchema.parse(
        await transactionRunner.transact(database, space, operation),
      );
    },
  });
}

/**
 * Per-space Durable Object kernel. The promise tail prevents D1 I/O from
 * allowing same-object calls to interleave; the D1 runner remains the durable
 * authority for idempotency and crash replay.
 */
export class DurableSingleWriterObject {
  #tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly spaceBinding: DurableSpaceBindingResolver,
    private readonly ledger: DurableWriterLedgerRunner,
  ) {}

  async submitSerialized(request: string): Promise<string> {
    const { envelope, attestationId } = decodeWriterRequest(request);
    return this.#serialize(async () => {
      try {
        const space = await this.spaceBinding.resolve(envelope, attestationId);
        assertSpaceContext(space);
        const result = LedgerCommandResultSchema.parse(
          await this.ledger.submit(space, envelope),
        );
        return encodeWriterResponse(result);
      } catch (error) {
        if (error instanceof DurableAdapterError) throw error;
        throw stableOperationFailure("Durable writer command failed");
      }
    });
  }

  async #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const prior = this.#tail;
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#tail = prior.then(() => current);
    await prior;
    try {
      return await operation();
    } finally {
      release?.();
    }
  }
}

/** Trusted Worker-side router implementing the provider-neutral port. */
export class CloudflareDurableSingleWriter implements SingleWriter {
  constructor(
    private readonly namespace: DurableObjectNamespaceLike<DurableWriterStubLike>,
    private readonly contextAttestor: DurableWriterContextAttestor,
  ) {}

  async submit(
    space: SpaceContext,
    rawEnvelope: LedgerCommandEnvelope,
  ): Promise<LedgerCommandResult> {
    assertSpaceContext(space);
    const envelope = LedgerCommandEnvelopeSchema.parse(rawEnvelope);
    const instanceName = await opaqueSpaceObjectName(space);
    try {
      const attestationId = await this.contextAttestor.attest(
        instanceName,
        space,
        envelope,
      );
      const serialized = await this.namespace
        .getByName(instanceName)
        .submitSerialized(encodeWriterRequest(envelope, attestationId));
      return decodeWriterResponse(serialized);
    } catch (error) {
      if (error instanceof DurableAdapterError) throw error;
      throw stableOperationFailure("Durable writer command failed");
    }
  }
}

function encodeWriterRequest(
  envelope: LedgerCommandEnvelope,
  attestationId: string,
): string {
  return JSON.stringify({
    format: WRITER_WIRE_FORMAT,
    version: WRITER_WIRE_VERSION,
    attestationId,
    envelope: LedgerCommandEnvelopeSchema.parse(envelope),
  });
}

function decodeWriterRequest(serialized: string): {
  readonly envelope: LedgerCommandEnvelope;
  readonly attestationId: string;
} {
  const record = parseStrictObject(parseWireJson(serialized), [
    "format",
    "version",
    "attestationId",
    "envelope",
  ]);
  if (
    record["format"] !== WRITER_WIRE_FORMAT ||
    record["version"] !== WRITER_WIRE_VERSION
  ) {
    throw new DurableAdapterError(
      "invalid-durable-request",
      "Durable Object request is invalid",
    );
  }
  const parsed = LedgerCommandEnvelopeSchema.safeParse(record["envelope"]);
  if (
    !parsed.success ||
    typeof record["attestationId"] !== "string" ||
    !/^att-v1:[a-f0-9]{64}$/.test(record["attestationId"])
  ) {
    throw new DurableAdapterError(
      "invalid-durable-request",
      "Durable Object request is invalid",
    );
  }
  return { envelope: parsed.data, attestationId: record["attestationId"] };
}

function encodeWriterResponse(result: LedgerCommandResult): string {
  return JSON.stringify({
    format: WRITER_WIRE_FORMAT,
    version: WRITER_WIRE_VERSION,
    result: LedgerCommandResultSchema.parse(result),
  });
}

function decodeWriterResponse(serialized: string): LedgerCommandResult {
  let raw: unknown;
  try {
    raw = JSON.parse(serialized) as unknown;
  } catch {
    throw new DurableAdapterError(
      "invalid-durable-response",
      "Durable Object response is invalid",
    );
  }
  let record: Readonly<Record<string, unknown>>;
  try {
    record = parseStrictObject(raw, ["format", "version", "result"]);
  } catch {
    throw new DurableAdapterError(
      "invalid-durable-response",
      "Durable Object response is invalid",
    );
  }
  if (
    record["format"] !== WRITER_WIRE_FORMAT ||
    record["version"] !== WRITER_WIRE_VERSION
  ) {
    throw new DurableAdapterError(
      "invalid-durable-response",
      "Durable Object response is invalid",
    );
  }
  const parsed = LedgerCommandResultSchema.safeParse(record["result"]);
  if (!parsed.success) {
    throw new DurableAdapterError(
      "invalid-durable-response",
      "Durable Object response is invalid",
    );
  }
  return parsed.data;
}
