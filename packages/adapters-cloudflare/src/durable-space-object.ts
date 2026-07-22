import type { Hasher } from "@memory-cortex/contracts";

import type { D1DatabaseLike } from "./cloudflare-types.js";
import { CloudflareD1LedgerTransactionRunner } from "./d1-ledger-runner.js";
import { DurableAdapterError, parseWireJson } from "./durable-routing.js";
import {
  DurableContextAttestationResolver,
  type DurableAttestationClock,
  type DurableContextAttestationPersistence,
} from "./durable-attestation.js";
import {
  DurableWorkQueueObject,
  type DurableWorkAlarmDrain,
  type DurableWorkClock,
  type DurableWorkSqlStorageLike,
} from "./durable-work.js";
import {
  DurableSingleWriterObject,
  createD1DurableWriterRunner,
  type DurableWriterLedgerRunner,
} from "./durable-writer.js";

/**
 * One logical per-space Durable Object RPC surface. A thin Cloudflare runtime
 * subclass can delegate its RPC and alarm methods to this coordinator.
 */
export class DurableSpaceCoordinatorObject {
  constructor(
    private readonly writer: DurableSingleWriterObject,
    private readonly work: DurableWorkQueueObject,
  ) {}

  async submitSerialized(request: string): Promise<string> {
    let raw: unknown;
    try {
      raw = parseWireJson(request);
    } catch {
      throw invalidRequest();
    }
    if (raw === null || typeof raw !== "object" || Array.isArray(raw))
      throw invalidRequest();
    const record = raw as Readonly<Record<string, unknown>>;
    switch (record["format"]) {
      case "memory-cortex/durable-writer":
        return this.writer.submitSerialized(request);
      case "memory-cortex/durable-work":
        return this.work.submitSerialized(request);
      default:
        throw invalidRequest();
    }
  }

  async alarm(): Promise<void> {
    await this.work.alarm();
  }

  verifyIntegrity(): void {
    this.work.verifyIntegrity();
  }
}

export function createDurableSpaceCoordinator(input: {
  readonly objectName: string;
  readonly storage: DurableWorkSqlStorageLike;
  readonly ledger: DurableWriterLedgerRunner;
  readonly attestationPersistence: DurableContextAttestationPersistence;
  readonly attestationClock: DurableAttestationClock;
  readonly workClock: DurableWorkClock;
  readonly alarmDrain: DurableWorkAlarmDrain;
}): DurableSpaceCoordinatorObject {
  const resolver = new DurableContextAttestationResolver(
    input.attestationPersistence,
    input.objectName,
    input.attestationClock,
  );
  return new DurableSpaceCoordinatorObject(
    new DurableSingleWriterObject(resolver, input.ledger),
    new DurableWorkQueueObject(
      input.storage,
      input.alarmDrain,
      input.workClock,
    ),
  );
}

/** Production composition for one per-space DO backed by the D1 ledger CAS. */
export function createD1DurableSpaceCoordinator(input: {
  readonly objectName: string;
  readonly storage: DurableWorkSqlStorageLike;
  readonly database: D1DatabaseLike;
  readonly hasher: Pick<Hasher, "digestJson">;
  readonly attestationPersistence: DurableContextAttestationPersistence;
  readonly attestationClock: DurableAttestationClock;
  readonly workClock: DurableWorkClock;
  readonly alarmDrain: DurableWorkAlarmDrain;
}): DurableSpaceCoordinatorObject {
  return createDurableSpaceCoordinator({
    objectName: input.objectName,
    storage: input.storage,
    ledger: createD1DurableWriterRunner(
      input.database,
      new CloudflareD1LedgerTransactionRunner(input.hasher),
    ),
    attestationPersistence: input.attestationPersistence,
    attestationClock: input.attestationClock,
    workClock: input.workClock,
    alarmDrain: input.alarmDrain,
  });
}

function invalidRequest(): DurableAdapterError {
  return new DurableAdapterError(
    "invalid-durable-request",
    "Durable Object request is invalid",
  );
}
