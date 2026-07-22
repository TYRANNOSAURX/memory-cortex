import {
  createSpaceContext,
  type Clock,
  type Compressor,
  type Hasher,
  type IdGenerator,
  type IncrementalHasher,
  type JsonValue,
  type LedgerCommandResult,
  type LedgerRead,
  type LedgerReadResult,
  type LedgerRow,
  type LedgerScan,
  type LedgerStore,
  type LedgerTransaction,
  type MigrationPlan,
  type MigrationResult,
  type ObjectMetadata,
  type ObjectReader,
  type ObjectStore,
  type ObjectWriter,
  type SpaceContext,
  type WriteOptions,
} from "@memory-cortex/contracts";
import { describe, expect, it } from "vitest";

import {
  StreamingBackupService,
  type RestoreCommit,
  type RestorePlan,
  type ScratchRestoreSession,
  type ScratchRestoreSink,
} from "../src/backup/index.js";
import fixtureJson from "./fixtures/phase36-core-backup-v1.json" with { type: "json" };

const NOW = "2032-03-04T05:06:07.000Z";

interface FrozenObject extends ObjectMetadata {
  readonly base64: string;
}

interface FrozenFixture {
  readonly fixture: "memory-cortex/core-backup-v1";
  readonly createdBy: "format-anchor-not-prior-release";
  readonly spaceId: string;
  readonly keys: {
    readonly body: string;
    readonly manifest: string;
    readonly latest: string;
  };
  readonly objects: readonly FrozenObject[];
}

const fixture = fixtureJson as FrozenFixture;

class Sha256Hasher implements Hasher {
  create(): IncrementalHasher {
    const chunks: Uint8Array[] = [];
    let complete = false;
    return {
      update(chunk): void {
        if (complete) throw new Error("hash complete");
        chunks.push(Uint8Array.from(chunk));
      },
      async digest(): Promise<string> {
        if (complete) throw new Error("hash complete");
        complete = true;
        return `sha256:${await sha256(concatenate(chunks))}`;
      },
    };
  }

  async digestJson(value: JsonValue): Promise<string> {
    return `sha256:${await sha256(new TextEncoder().encode(canonicalJson(value)))}`;
  }
}

class EmptyLedger implements LedgerStore {
  async read(
    _space: SpaceContext,
    operation: LedgerRead,
  ): Promise<LedgerReadResult> {
    if (operation.type === "get-chain-head") {
      return { type: "chain-head", revision: null, sequence: 0, hash: null };
    }
    if (operation.type === "get-command-result") {
      return { type: "command-result", result: null };
    }
    return { type: "fact", fact: null };
  }

  async transact(
    _space: SpaceContext,
    _operation: LedgerTransaction,
  ): Promise<LedgerCommandResult> {
    throw new Error("not used");
  }

  async *scan(
    _space: SpaceContext,
    _request: LedgerScan,
  ): AsyncIterable<LedgerRow> {}

  async migrate(plan: MigrationPlan): Promise<MigrationResult> {
    return {
      fromVersion: plan.fromVersion,
      toVersion: plan.toVersion,
      appliedStepIds: plan.steps.map(({ id }) => id),
    };
  }
}

class FixtureObjectStore implements ObjectStore {
  readonly objects = new Map<
    string,
    { bytes: Uint8Array; metadata: ObjectMetadata }
  >();

  constructor(seed: readonly FrozenObject[] = []) {
    for (const object of seed) {
      const { base64, ...metadata } = object;
      this.objects.set(object.key, {
        bytes: decodeBase64(base64),
        metadata,
      });
    }
  }

  async createWriter(
    _space: SpaceContext,
    key: string,
    options: WriteOptions,
  ): Promise<ObjectWriter> {
    const chunks: Uint8Array[] = [];
    return {
      write: async (chunk) => {
        chunks.push(Uint8Array.from(chunk));
      },
      commit: async (commit) => {
        const bytes = concatenate(chunks);
        const metadata: ObjectMetadata = {
          key,
          size: bytes.byteLength,
          checksum: commit.checksum,
          contentType: options.contentType,
          ...(options.contentEncoding === undefined
            ? {}
            : { contentEncoding: options.contentEncoding }),
          createdAt: NOW,
          metadata: { ...options.metadata, ...commit.metadata },
        };
        this.objects.set(key, { bytes, metadata });
        return metadata;
      },
      abort: async () => undefined,
    };
  }

  async openReader(_space: SpaceContext, key: string): Promise<ObjectReader> {
    const object = this.required(key);
    return {
      async *[Symbol.asyncIterator]() {
        yield object.bytes;
      },
    };
  }

  async head(
    _space: SpaceContext,
    key: string,
  ): Promise<ObjectMetadata | null> {
    return this.objects.get(key)?.metadata ?? null;
  }

  async *list(
    _space: SpaceContext,
    prefix: string,
  ): AsyncIterable<ObjectMetadata> {
    for (const [key, object] of this.objects) {
      if (key.startsWith(prefix)) yield object.metadata;
    }
  }

  required(key: string): { bytes: Uint8Array; metadata: ObjectMetadata } {
    const object = this.objects.get(key);
    if (object === undefined) throw new Error("fixture object missing");
    return object;
  }
}

class CaptureRestore implements ScratchRestoreSink {
  readonly plans: RestorePlan[] = [];
  readonly commits: RestoreCommit[] = [];
  rows = 0;

  async begin(
    _space: SpaceContext,
    plan: RestorePlan,
  ): Promise<ScratchRestoreSession> {
    this.plans.push(plan);
    return {
      isEmpty: async () => true,
      write: async () => {
        this.rows += 1;
      },
      commit: async (commit) => {
        this.commits.push(commit);
      },
      abort: async () => undefined,
    };
  }
}

const noCompression: Compressor = {
  compress(): AsyncIterable<Uint8Array> {
    throw new Error("fixture uses no compression");
  },
  decompress(): AsyncIterable<Uint8Array> {
    throw new Error("fixture uses no compression");
  },
};

const clock: Clock = { now: () => new Date(NOW), async sleep() {} };
const ids: IdGenerator = { generate: () => "phase36-backup-v1" };
const space = createSpaceContext({
  spaceId: fixture.spaceId,
  principalId: "phase36-fixture-admin",
  authority: "admin",
  capabilities: ["backup:read", "backup:write"],
});

function backup(objects: ObjectStore): StreamingBackupService {
  return new StreamingBackupService({
    space,
    ledger: new EmptyLedger(),
    objects,
    compressor: noCompression,
    hasher: new Sha256Hasher(),
    clock,
    ids,
  });
}

describe("Phase 3.6 backup format compatibility anchor", () => {
  it("restores the frozen v1 bytes and still regenerates them byte-for-byte", async () => {
    expect(fixture.createdBy).toBe("format-anchor-not-prior-release");
    const seeded = new FixtureObjectStore(fixture.objects);
    const sink = new CaptureRestore();
    await expect(backup(seeded).restoreLatest(sink)).resolves.toMatchObject({
      manifest: { formatVersion: 1, ledgerRecords: 0 },
      snapshot: { sequence: 0, chainHead: null },
    });
    expect(sink.rows).toBe(0);
    expect(sink.plans[0]?.connectorAuthState).toBe("reauth-required");
    expect(sink.commits[0]?.connectorAuthState).toBe("reauth-required");

    const generated = new FixtureObjectStore();
    const receipt = await backup(generated).createBackup({
      compression: "none",
    });
    expect(receipt.manifestObjectKey).toBe(fixture.keys.manifest);
    for (const expected of fixture.objects) {
      const actual = generated.required(expected.key);
      const { base64: _ignored, ...expectedMetadata } = expected;
      expect(actual.metadata).toEqual(expectedMetadata);
      expect(encodeBase64(actual.bytes)).toBe(expected.base64);
    }
  });
});

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes).buffer),
  );
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function concatenate(chunks: readonly Uint8Array[]): Uint8Array {
  const output = new Uint8Array(
    chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function decodeBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

function encodeBase64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}
