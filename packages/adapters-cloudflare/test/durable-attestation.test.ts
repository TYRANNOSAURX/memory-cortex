import { describe, expect, it } from "vitest";
import {
  createSpaceContext,
  type LedgerCommandEnvelope,
  type SpaceContext,
} from "@memory-cortex/contracts";

import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
  D1Value,
} from "../src/cloudflare-types.js";
import {
  D1ContextAttestationPersistence,
  DurableContextAttestationIssuer,
  DurableContextAttestationResolver,
  type DurableAttestationClock,
  type DurableAttestationRandom,
  type DurableContextAttestationConsume,
  type DurableContextAttestationPersistence,
  type DurableContextAttestationRecord,
} from "../src/durable-attestation.js";
import { opaqueSpaceObjectName } from "../src/durable-routing.js";
import {
  CloudflareDurableSingleWriter,
  DurableSingleWriterObject,
  type DurableWriterStubLike,
} from "../src/durable-writer.js";

function envelope(index: number): LedgerCommandEnvelope {
  return {
    protocolVersion: 1,
    commandId: `attested-command-${index}`,
    idempotencyKey: `attested-idempotency-${index}`,
    issuedAt: "2030-01-01T00:00:00.000Z",
    command: {
      type: "purge-source",
      connectorInstanceId: "synthetic-connector",
      externalId: `synthetic-external-${index}`,
      reason: "synthetic test",
    },
  };
}

function context(): SpaceContext {
  return createSpaceContext({
    spaceId: "dynamic-space",
    principalId: "dynamic-principal",
    authority: "connector",
    capabilities: ["source:read", "source:manage", "memory:write"],
  });
}

class MutableAttestationClock implements DurableAttestationClock {
  constructor(private milliseconds: number) {}

  now(): Date {
    return new Date(this.milliseconds);
  }

  advance(milliseconds: number): void {
    this.milliseconds += milliseconds;
  }
}

class CounterRandom implements DurableAttestationRandom {
  #counter = 0;

  bytes(length: number): Uint8Array {
    this.#counter += 1;
    const bytes = new Uint8Array(length);
    bytes.fill(this.#counter);
    return bytes;
  }
}

class MemoryAttestationPersistence implements DurableContextAttestationPersistence {
  readonly records = new Map<string, DurableContextAttestationRecord>();

  async insert(record: DurableContextAttestationRecord): Promise<boolean> {
    if (this.records.has(record.attestationId)) return false;
    this.records.set(record.attestationId, structuredClone(record));
    return true;
  }

  async pruneExpired(nowMs: number, limit: number): Promise<void> {
    let removed = 0;
    for (const [id, record] of this.records) {
      if (record.expiresAtMs <= nowMs && removed < limit) {
        this.records.delete(id);
        removed += 1;
      }
    }
  }

  async consume(
    request: DurableContextAttestationConsume,
  ): Promise<DurableContextAttestationRecord | null> {
    const record = this.records.get(request.attestationId);
    if (record === undefined) return null;
    if (record.expiresAtMs <= request.nowMs) {
      this.records.delete(request.attestationId);
      return null;
    }
    if (
      record.objectName !== request.objectName ||
      record.envelopeHash !== request.envelopeHash
    ) {
      return null;
    }
    this.records.delete(request.attestationId);
    return structuredClone(record);
  }
}

describe("expiring single-use writer context attestations", () => {
  it("prevents cross-object, cross-envelope, replay, and concurrent reuse", async () => {
    const clock = new MutableAttestationClock(
      Date.parse("2030-01-01T00:00:00.000Z"),
    );
    const persistence = new MemoryAttestationPersistence();
    const issuer = new DurableContextAttestationIssuer(
      persistence,
      clock,
      new CounterRandom(),
      { ttlMs: 1_000 },
    );
    const trustedContext = context();
    const objectName = await opaqueSpaceObjectName(trustedContext);
    const otherObjectName = await opaqueSpaceObjectName(
      createSpaceContext({
        spaceId: "other-space",
        principalId: "other-principal",
        authority: "admin",
        capabilities: ["memory:write"],
      }),
    );
    const original = envelope(1);
    const attestationId = await issuer.attest(
      objectName,
      trustedContext,
      original,
    );
    await expect(
      new DurableContextAttestationResolver(
        persistence,
        otherObjectName,
        clock,
      ).resolve(original, attestationId),
    ).rejects.toMatchObject({ code: "invalid-durable-attestation" });
    expect(persistence.records.has(attestationId)).toBe(true);
    await expect(
      new DurableContextAttestationResolver(
        persistence,
        objectName,
        clock,
      ).resolve(envelope(2), attestationId),
    ).rejects.toMatchObject({ code: "invalid-durable-attestation" });
    expect(persistence.records.has(attestationId)).toBe(true);

    const resolver = new DurableContextAttestationResolver(
      persistence,
      objectName,
      clock,
    );
    const settled = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        resolver.resolve(original, attestationId),
      ),
    );
    const fulfilled = settled.filter((result) => result.status === "fulfilled");
    const rejected = settled.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(19);
    const resolved = fulfilled[0];
    if (resolved?.status !== "fulfilled") throw new Error("test invariant");
    expect(resolved.value).toMatchObject({
      spaceId: trustedContext.spaceId,
      principalId: trustedContext.principalId,
      authority: trustedContext.authority,
    });
    expect([...resolved.value.capabilities].sort()).toEqual(
      [...trustedContext.capabilities].sort(),
    );
    await expect(
      resolver.resolve(original, attestationId),
    ).rejects.toMatchObject({ code: "invalid-durable-attestation" });
  });

  it("expires without resolving and never puts raw identity in the DO RPC", async () => {
    const clock = new MutableAttestationClock(
      Date.parse("2030-01-01T00:00:00.000Z"),
    );
    const persistence = new MemoryAttestationPersistence();
    const issuer = new DurableContextAttestationIssuer(
      persistence,
      clock,
      new CounterRandom(),
      { ttlMs: 10 },
    );
    const trustedContext = context();
    const objectName = await opaqueSpaceObjectName(trustedContext);
    const resolver = new DurableContextAttestationResolver(
      persistence,
      objectName,
      clock,
    );
    const expiringId = await issuer.attest(
      objectName,
      trustedContext,
      envelope(3),
    );
    clock.advance(10);
    await expect(
      resolver.resolve(envelope(3), expiringId),
    ).rejects.toMatchObject({ code: "invalid-durable-attestation" });

    const requests: string[] = [];
    const object = new DurableSingleWriterObject(resolver, {
      async submit(space, submitted) {
        expect(space).toMatchObject({
          principalId: trustedContext.principalId,
          authority: trustedContext.authority,
        });
        return {
          protocolVersion: 1,
          status: "idempotent-replay",
          commandId: submitted.commandId,
          revision: "revision-attested",
        };
      },
    });
    const namespace = {
      getByName(name: string): DurableWriterStubLike {
        expect(name).toBe(objectName);
        return {
          async submitSerialized(request) {
            requests.push(request);
            return object.submitSerialized(request);
          },
        };
      },
    };
    const writer = new CloudflareDurableSingleWriter(namespace, issuer);
    await expect(
      writer.submit(trustedContext, envelope(4)),
    ).resolves.toMatchObject({ status: "idempotent-replay" });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("att-v1:");
    expect(requests[0]).not.toContain(trustedContext.spaceId);
    expect(requests[0]).not.toContain(trustedContext.principalId);
    const wire = JSON.parse(requests[0] ?? "null") as Record<string, unknown>;
    expect(wire).not.toHaveProperty("spaceId");
    expect(wire).not.toHaveProperty("principalId");
    expect(wire).not.toHaveProperty("authority");
    expect(wire).not.toHaveProperty("capabilities");
    expect(persistence.records.size).toBe(0);
  });

  it("returns stable errors without persistence exception canaries", async () => {
    const clock = new MutableAttestationClock(1_900_000_000_000);
    const objectName = await opaqueSpaceObjectName(context());
    const canary = "private-attestation-storage-canary";
    const failing: DurableContextAttestationPersistence = {
      async insert() {
        throw new Error(canary);
      },
      async pruneExpired() {
        throw new Error(canary);
      },
      async consume() {
        throw new Error(canary);
      },
    };
    const issuer = new DurableContextAttestationIssuer(
      failing,
      clock,
      new CounterRandom(),
    );
    try {
      await issuer.attest(objectName, context(), envelope(5));
      throw new Error("expected issuer failure");
    } catch (error) {
      expect(String(error)).toContain("Durable writer attestation failed");
      expect(String(error)).not.toContain(canary);
    }
    const resolver = new DurableContextAttestationResolver(
      failing,
      objectName,
      clock,
    );
    try {
      await resolver.resolve(envelope(5), `att-v1:${"b".repeat(64)}`);
      throw new Error("expected resolver failure");
    } catch (error) {
      expect(String(error)).toContain("Durable writer attestation failed");
      expect(String(error)).not.toContain(canary);
    }
  });
});

class AttestationD1 implements D1DatabaseLike {
  readonly records = new Map<string, readonly D1Value[]>();
  initialized = false;

  prepare(query: string): D1PreparedStatementLike {
    return new AttestationStatement(this, query);
  }

  async batch<T = Record<string, unknown>>(): Promise<
    readonly D1ResultLike<T>[]
  > {
    return [];
  }

  async exec(): Promise<{ readonly count: number; readonly duration: number }> {
    this.initialized = true;
    return { count: 1, duration: 0 };
  }
}

class AttestationStatement implements D1PreparedStatementLike {
  #values: readonly D1Value[] = [];

  constructor(
    private readonly database: AttestationD1,
    private readonly query: string,
  ) {}

  bind(...values: readonly D1Value[]): D1PreparedStatementLike {
    this.#values = values;
    return this;
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    if (this.query.includes("INSERT INTO mc_context_attestations")) {
      const id = this.#values[0] as string;
      if (this.database.records.has(id)) return null;
      this.database.records.set(id, structuredClone(this.#values));
      return { attestation_id: id } as T;
    }
    if (this.query.includes("DELETE FROM mc_context_attestations")) {
      const [id, objectName, envelopeHash, nowMs] = this.#values as readonly [
        string,
        string,
        string,
        number,
      ];
      const record = this.database.records.get(id);
      if (
        record === undefined ||
        record[1] !== objectName ||
        record[2] !== envelopeHash ||
        (record[8] as number) <= nowMs
      ) {
        return null;
      }
      this.database.records.delete(id);
      return {
        attestation_id: record[0],
        object_name: record[1],
        envelope_hash: record[2],
        space_id: record[3],
        principal_id: record[4],
        authority: record[5],
        capabilities_json: record[6],
        issued_at: record[7],
        expires_at: record[8],
      } as T;
    }
    return null;
  }

  async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    return { success: true, results: [] };
  }

  async run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    return { success: true, results: [] };
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    return [];
  }
}

describe("D1 context attestation persistence", () => {
  it("uses atomic insert and exact DELETE RETURNING consume semantics", async () => {
    const database = new AttestationD1();
    const persistence = new D1ContextAttestationPersistence(database);
    await persistence.initialize();
    expect(database.initialized).toBe(true);
    const record: DurableContextAttestationRecord = {
      formatVersion: 1,
      attestationId: `att-v1:${"c".repeat(64)}`,
      objectName: "d".repeat(64),
      envelopeHash: "e".repeat(64),
      issuedAtMs: 1_900_000_000_000,
      expiresAtMs: 1_900_000_001_000,
      context: {
        spaceId: "d1-space",
        principalId: "d1-principal",
        authority: "interactive",
        capabilities: ["memory:write"],
      },
    };
    await expect(persistence.insert(record)).resolves.toBe(true);
    await expect(persistence.insert(record)).resolves.toBe(false);
    await expect(
      persistence.consume({
        attestationId: record.attestationId,
        objectName: "f".repeat(64),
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
  });
});
