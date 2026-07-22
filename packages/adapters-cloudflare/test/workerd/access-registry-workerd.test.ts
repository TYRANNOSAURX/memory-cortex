import { env } from "cloudflare:test";
import { createSpaceContext, type Capability } from "@memory-cortex/contracts";
import { describe, expect, it } from "vitest";

import type { CloudflareAccessClaims } from "../../src/access.js";
import {
  D1AccessCredentialBindingResolver,
  D1AccessRegistryAdmin,
  accessCredentialKey,
  accessRoleProfile,
  initializeD1AccessRegistry,
  type AccessCredentialBinding,
  type AccessRegistryClock,
  type AccessRegistryRandom,
  type AccessRole,
  type RegisteredSpace,
} from "../../src/access-registry.js";

const rawSubjectCanary = "workerd-raw-subject-canary";
const emailCanary = ["workerd-email-canary", "example.invalid"].join("@");

class IncrementingClock implements AccessRegistryClock {
  #nowMs = 1_900_000_000_000;

  now(): Date {
    const value = new Date(this.#nowMs);
    this.#nowMs += 1;
    return value;
  }
}

class SequenceRandom implements AccessRegistryRandom {
  #next: number;

  constructor(start = 1) {
    this.#next = start;
  }

  bytes(length: number): Uint8Array {
    const bytes = new Uint8Array(length);
    new DataView(bytes.buffer).setUint32(length - 4, this.#next);
    this.#next += 1;
    return bytes;
  }
}

class FixedSequenceRandom implements AccessRegistryRandom {
  constructor(private readonly values: readonly number[]) {}

  #index = 0;

  bytes(length: number): Uint8Array {
    const bytes = new Uint8Array(length);
    const value = this.values[this.#index] ?? this.values.at(-1) ?? 0;
    this.#index += 1;
    new DataView(bytes.buffer).setUint32(length - 4, value);
    return bytes;
  }
}

function installAdminContext(capabilities?: readonly Capability[]) {
  return createSpaceContext({
    spaceId: `spc-v1:${"9".repeat(64)}`,
    principalId: "bootstrap-install-admin",
    authority: "admin",
    capabilities: capabilities ?? ["operations:read", "operations:admin"],
  });
}

function human(id: string) {
  return { kind: "human" as const, id };
}

function verifiedClaims(
  sub: string,
  injectedSpace: string,
): CloudflareAccessClaims {
  return {
    iss: "https://synthetic.cloudflareaccess.com",
    aud: "synthetic-audience",
    sub,
    exp: 2_000_000_000,
    type: "app",
    iat: 1_999_999_000,
    email: emailCanary,
    space_id: injectedSpace,
    spaceId: injectedSpace,
    role: "install-admin",
    authority: "admin",
    capabilities: ["operations:admin", "memory:read"],
  };
}

function makeAdmin(options?: { readonly random?: AccessRegistryRandom }) {
  return new D1AccessRegistryAdmin(
    env.CONTEXT_ATTESTATIONS,
    installAdminContext(),
    {
      clock: new IncrementingClock(),
      random: options?.random ?? new SequenceRandom(),
    },
  );
}

async function resetRegistry(): Promise<void> {
  await env.CONTEXT_ATTESTATIONS.batch([
    env.CONTEXT_ATTESTATIONS.prepare("DELETE FROM mc_access_bindings"),
    env.CONTEXT_ATTESTATIONS.prepare("DELETE FROM mc_spaces"),
  ]);
}

function seededPermutation(length: number): number[] {
  const values = Array.from({ length }, (_, index) => index);
  let state = 0x6d_2b_79_f5;
  for (let index = values.length - 1; index > 0; index -= 1) {
    state = Math.imul(state ^ (state >>> 15), 1 | state);
    state ^= state + Math.imul(state ^ (state >>> 7), 61 | state);
    const random = ((state ^ (state >>> 14)) >>> 0) / 4_294_967_296;
    const swap = Math.floor(random * (index + 1));
    [values[index], values[swap]] = [values[swap] ?? 0, values[index] ?? 0];
  }
  return values;
}

describe("real D1 Access N-space registry", () => {
  it("isolates randomized subjects across many opaque spaces with identical logical display IDs", async () => {
    await initializeD1AccessRegistry(env.CONTEXT_ATTESTATIONS);
    await resetRegistry();
    const admin = makeAdmin();
    const roles: readonly AccessRole[] = [
      "interactive",
      "ingest",
      "session-miner",
      "backup",
      "install-admin",
    ];
    const count = 40;
    const spaces: RegisteredSpace[] = [];
    for (let index = 0; index < count; index += 1) {
      spaces.push(
        await admin.createSpace({ displayName: "identical-logical-id" }),
      );
    }
    expect(new Set(spaces.map((space) => space.spaceId)).size).toBe(count);
    expect(
      spaces.every((space) => /^spc-v1:[a-f0-9]{64}$/.test(space.spaceId)),
    ).toBe(true);

    const bindings: AccessCredentialBinding[] = [];
    for (let index = 0; index < count; index += 1) {
      const space = spaces[index];
      const role = roles[index % roles.length];
      if (space === undefined || role === undefined)
        throw new Error("synthetic fixture is incomplete");
      bindings.push(
        await admin.bindCredential({
          credential: human(`${rawSubjectCanary}-${index}`),
          spaceId: space.spaceId,
          role,
        }),
      );
    }

    const resolutionOrder = seededPermutation(count);
    const resolved = await Promise.all(
      resolutionOrder.map(async (index) => {
        const maliciousSpace = spaces[(index + 1) % spaces.length]?.spaceId;
        if (maliciousSpace === undefined)
          throw new Error("synthetic fixture is incomplete");
        return {
          index,
          identity: await new D1AccessCredentialBindingResolver(
            env.CONTEXT_ATTESTATIONS,
          ).resolve(
            verifiedClaims(`${rawSubjectCanary}-${index}`, maliciousSpace),
          ),
        };
      }),
    );
    for (const item of resolved) {
      const { identity, index } = item;
      const binding = bindings[index];
      if (binding === undefined)
        throw new Error("synthetic fixture is incomplete");
      const profile = accessRoleProfile(binding.role);
      expect(identity.spaceId).toBe(binding.spaceId);
      expect(identity.authority).toBe(profile.authority);
      expect(identity.capabilities).toEqual(profile.capabilities);
      expect(identity.principalId).toBe(
        `access-v1:human:${binding.credentialKey}`,
      );
      expect(JSON.stringify(identity)).not.toContain(
        `${rawSubjectCanary}-${index}`,
      );
    }

    await expect(
      admin.bindCredential({
        credential: human(`${rawSubjectCanary}-0`),
        spaceId: spaces[1]?.spaceId,
        role: bindings[0]?.role,
      }),
    ).rejects.toThrow("Access registry update conflicted");

    const displayCount = await env.CONTEXT_ATTESTATIONS.prepare(
      "SELECT COUNT(*) AS count FROM mc_spaces WHERE display_name = ?",
    )
      .bind("identical-logical-id")
      .first<{ readonly count: number }>();
    expect(displayCount?.count).toBe(count);

    // Mirror the production mc_facts composite key and prove that the same
    // logical fact ID remains independent under two canonical space IDs.
    await env.CONTEXT_ATTESTATIONS.exec(
      "CREATE TABLE IF NOT EXISTS mc_facts (space_id TEXT NOT NULL, fact_id TEXT NOT NULL, fact_json TEXT NOT NULL, dedupe_fingerprint TEXT, PRIMARY KEY (space_id, fact_id))",
    );
    await env.CONTEXT_ATTESTATIONS.prepare(
      "DELETE FROM mc_facts WHERE fact_id = ?",
    )
      .bind("identical-logical-fact")
      .run();
    const firstSpace = spaces[0]?.spaceId;
    const secondSpace = spaces[1]?.spaceId;
    if (firstSpace === undefined || secondSpace === undefined)
      throw new Error("synthetic fixture is incomplete");
    await env.CONTEXT_ATTESTATIONS.batch([
      env.CONTEXT_ATTESTATIONS.prepare(
        "INSERT INTO mc_facts(space_id, fact_id, fact_json) VALUES (?, ?, ?)",
      ).bind(firstSpace, "identical-logical-fact", '{"space":1}'),
      env.CONTEXT_ATTESTATIONS.prepare(
        "INSERT INTO mc_facts(space_id, fact_id, fact_json) VALUES (?, ?, ?)",
      ).bind(secondSpace, "identical-logical-fact", '{"space":2}'),
    ]);
    const logicalRows = await env.CONTEXT_ATTESTATIONS.prepare(
      "SELECT space_id, fact_json FROM mc_facts WHERE fact_id = ? ORDER BY space_id",
    )
      .bind("identical-logical-fact")
      .all<{ readonly space_id: string; readonly fact_json: string }>();
    expect(logicalRows.results).toHaveLength(2);
    expect(new Set(logicalRows.results?.map((row) => row.space_id)).size).toBe(
      2,
    );

    const stored = await env.CONTEXT_ATTESTATIONS.prepare(
      `SELECT credential_key, credential_kind, space_id, role, status
         FROM mc_access_bindings ORDER BY credential_key`,
    ).all();
    const serialized = JSON.stringify(stored.results);
    expect(serialized).not.toContain(rawSubjectCanary);
    expect(serialized).not.toContain(emailCanary);
    const columns = await env.CONTEXT_ATTESTATIONS.prepare(
      "PRAGMA table_info(mc_access_bindings)",
    ).all<{ readonly name: string }>();
    expect(columns.results?.map((column) => column.name)).toEqual([
      "credential_key",
      "credential_kind",
      "space_id",
      "role",
      "status",
      "revision",
      "created_at",
      "updated_at",
    ]);
  });

  it("enforces FK adoption, optimistic CAS, lifecycle denial, and generic errors", async () => {
    await initializeD1AccessRegistry(env.CONTEXT_ATTESTATIONS);
    await resetRegistry();
    const adoptedId = `spc-v1:${"a".repeat(64)}`;
    const admin = makeAdmin();
    const adopted = await admin.adoptSpace({
      spaceId: adoptedId,
      displayName: "Adopted space",
    });
    await expect(
      admin.adoptSpace({
        spaceId: adoptedId,
        displayName: "Adopted space",
      }),
    ).resolves.toEqual(adopted);
    await expect(
      admin.adoptSpace({
        spaceId: adoptedId,
        displayName: "Collision canary",
      }),
    ).rejects.toThrow("Access registry update conflicted");

    const collisionId = `spc-v1:${"0".repeat(63)}1`;
    await admin.adoptSpace({
      spaceId: collisionId,
      displayName: "Existing random collision",
    });
    const retryingAdmin = makeAdmin({
      random: new FixedSequenceRandom([1, 2]),
    });
    const afterCollision = await retryingAdmin.createSpace({
      displayName: "Created after collision",
    });
    expect(afterCollision.spaceId).toBe(`spc-v1:${"0".repeat(63)}2`);

    const bound = await admin.bindCredential({
      credential: human(rawSubjectCanary),
      spaceId: adopted.spaceId,
      role: "interactive",
    });
    await expect(
      admin.bindCredential({
        credential: human(rawSubjectCanary),
        spaceId: adopted.spaceId,
        role: "interactive",
      }),
    ).resolves.toEqual(bound);
    await expect(
      admin.bindCredential({
        credential: human("missing-space-subject-canary"),
        spaceId: `spc-v1:${"d".repeat(64)}`,
        role: "interactive",
      }),
    ).rejects.toThrow("Access registry operation failed");

    const cas = await Promise.allSettled([
      admin.updateCredential({
        credential: human(rawSubjectCanary),
        expectedRevision: bound.revision,
        role: "backup",
      }),
      admin.updateCredential({
        credential: human(rawSubjectCanary),
        expectedRevision: bound.revision,
        role: "ingest",
      }),
    ]);
    expect(cas.filter((result) => result.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(cas.filter((result) => result.status === "rejected")).toHaveLength(
      1,
    );
    const winner = cas.find((result) => result.status === "fulfilled");
    if (winner?.status !== "fulfilled")
      throw new Error("synthetic CAS did not produce a winner");

    const disabledBinding = await admin.updateCredential({
      credential: human(rawSubjectCanary),
      expectedRevision: winner.value.revision,
      status: "disabled",
    });
    const resolver = new D1AccessCredentialBindingResolver(
      env.CONTEXT_ATTESTATIONS,
    );
    const failureMessages: string[] = [];
    for (const subject of [rawSubjectCanary, "unknown-subject-canary"]) {
      try {
        await resolver.resolve(verifiedClaims(subject, adopted.spaceId));
        throw new Error("expected resolution failure");
      } catch (error) {
        failureMessages.push(String(error));
      }
    }
    const reenabled = await admin.updateCredential({
      credential: human(rawSubjectCanary),
      expectedRevision: disabledBinding.revision,
      status: "active",
    });
    const disabledSpace = await admin.updateSpace({
      spaceId: adopted.spaceId,
      expectedRevision: adopted.revision,
      status: "disabled",
    });
    expect(disabledSpace.status).toBe("disabled");
    await expect(
      admin.updateSpace({
        spaceId: adopted.spaceId,
        expectedRevision: adopted.revision,
        displayName: "Stale update canary",
      }),
    ).rejects.toThrow("Access registry update conflicted");
    try {
      await resolver.resolve(
        verifiedClaims(rawSubjectCanary, afterCollision.spaceId),
      );
      throw new Error("expected resolution failure");
    } catch (error) {
      failureMessages.push(String(error));
    }
    expect(reenabled.status).toBe("active");
    expect(new Set(failureMessages)).toEqual(
      new Set(["AccessRegistryError: Access credential is unavailable"]),
    );
    expect(failureMessages.join(" ")).not.toContain(rawSubjectCanary);
    expect(failureMessages.join(" ")).not.toContain("unknown-subject-canary");

    const installSpace = await admin.createSpace({
      displayName: "Installation control",
    });
    await admin.bindCredential({
      credential: human("install-admin-subject-canary"),
      spaceId: installSpace.spaceId,
      role: "install-admin",
    });
    const installIdentity = await resolver.resolve(
      verifiedClaims("install-admin-subject-canary", adopted.spaceId),
    );
    expect(installIdentity.capabilities).toEqual([
      "operations:read",
      "operations:admin",
    ]);
    expect(installIdentity.capabilities).not.toContain("memory:read");
    expect(installIdentity.capabilities).not.toContain("memory:write");
    expect(installIdentity.capabilities).not.toContain("source:read");
    expect(installIdentity.capabilities).not.toContain("backup:read");

    const subjectKey = await accessCredentialKey(human(rawSubjectCanary));
    expect(JSON.stringify({ subjectKey })).not.toContain(rawSubjectCanary);
  });
});
