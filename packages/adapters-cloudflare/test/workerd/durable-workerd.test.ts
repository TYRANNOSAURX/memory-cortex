import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  D1ContextAttestationPersistence,
  type DurableContextAttestationRecord,
} from "../../src/durable-attestation.js";

const objectName = "a".repeat(64);

type MemoryCortexSpaceStub = DurableObjectStub & {
  submitSerialized(request: string): Promise<string>;
};

function workRequest(operation: Readonly<Record<string, unknown>>): string {
  return JSON.stringify({
    format: "memory-cortex/durable-work",
    version: 1,
    operation,
  });
}

async function submit(
  stub: MemoryCortexSpaceStub,
  operation: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  const serialized = await stub.submitSerialized(workRequest(operation));
  return (JSON.parse(serialized) as { readonly result: unknown }).result;
}

describe("real workerd SQLite Durable Object", () => {
  it("executes the schema, constraints, transactionSync queue, and alarm", async () => {
    const stub = env.MEMORY_CORTEX_SPACE.getByName(
      objectName,
    ) as MemoryCortexSpaceStub;
    const scheduled = await submit(stub, {
      type: "schedule",
      desired: {
        workId: "workerd-work",
        operation: "index",
        collection: "documents",
        resourceKey: "resource",
        generation: 1,
        payload: { runtime: "workerd" },
        maxAttempts: 3,
      },
    });
    expect(scheduled).toMatchObject({ disposition: "scheduled" });

    await runInDurableObject(stub, async (_instance, state) => {
      const tables = state.storage.sql
        .exec<{ readonly name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'mc_work_%' ORDER BY name",
        )
        .toArray()
        .map((row) => row.name);
      expect(tables).toContain("mc_work_items");
      expect(tables).toContain("mc_work_current");
      expect(await state.storage.getAlarm()).not.toBeNull();

      expect(() =>
        state.storage.sql
          .exec(
            `INSERT INTO mc_work_items(
              work_id, operation, collection, resource_key, target_key,
              generation, payload_json, max_attempts, order_value,
              available_at, attempt, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            "constraint-probe",
            "index",
            "documents",
            "resource",
            "wrong-target-key",
            1,
            "{}",
            3,
            999,
            Date.now(),
            0,
            "queued",
          )
          .toArray(),
      ).toThrow();
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
    });

    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        submit(stub, {
          type: "schedule",
          desired: {
            workId: `parallel-${index}`,
            operation: "index",
            collection: "documents",
            resourceKey: `resource-${index}`,
            generation: 1,
            payload: { index },
            maxAttempts: 3,
          },
        }),
      ),
    );
    const claims = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        submit(stub, {
          type: "claim",
          request: {
            workerId: `worker-${index}`,
            kinds: ["index"],
            limit: 1,
            leaseDurationMs: 5_000,
          },
        }),
      ),
    );
    const leases = claims.flatMap((claim) => claim as readonly unknown[]);
    expect(leases).toHaveLength(20);
  });

  it("executes real D1 atomic attestation insert, prune, and consume", async () => {
    const persistence = new D1ContextAttestationPersistence(
      env.CONTEXT_ATTESTATIONS,
    );
    await persistence.initialize();
    const record: DurableContextAttestationRecord = {
      formatVersion: 1,
      attestationId: `att-v1:${"b".repeat(64)}`,
      objectName: "c".repeat(64),
      envelopeHash: "d".repeat(64),
      issuedAtMs: 1_900_000_000_000,
      expiresAtMs: 1_900_000_001_000,
      context: {
        spaceId: "workerd-space",
        principalId: "workerd-principal",
        authority: "session-miner",
        capabilities: ["memory:write"],
      },
    };
    await expect(persistence.insert(record)).resolves.toBe(true);
    await expect(persistence.insert(record)).resolves.toBe(false);
    await expect(
      persistence.consume({
        attestationId: record.attestationId,
        objectName: "e".repeat(64),
        envelopeHash: record.envelopeHash,
        nowMs: record.issuedAtMs,
      }),
    ).resolves.toBeNull();
    await expect(
      persistence.consume({
        attestationId: record.attestationId,
        objectName: record.objectName,
        envelopeHash: record.envelopeHash,
        nowMs: record.issuedAtMs,
      }),
    ).resolves.toMatchObject({ context: record.context });
    await expect(
      persistence.consume({
        attestationId: record.attestationId,
        objectName: record.objectName,
        envelopeHash: record.envelopeHash,
        nowMs: record.issuedAtMs,
      }),
    ).resolves.toBeNull();

    const expired = {
      ...record,
      attestationId: `att-v1:${"f".repeat(64)}`,
      expiresAtMs: record.issuedAtMs + 1,
    };
    await expect(persistence.insert(expired)).resolves.toBe(true);
    await persistence.pruneExpired(record.issuedAtMs + 1, 100);
    await expect(
      persistence.consume({
        attestationId: expired.attestationId,
        objectName: expired.objectName,
        envelopeHash: expired.envelopeHash,
        nowMs: record.issuedAtMs,
      }),
    ).resolves.toBeNull();
  });
});
