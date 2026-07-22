import { createSpaceContext } from "@memory-cortex/contracts";
import { describe, expect, it } from "vitest";

import type { CloudflareAccessClaims } from "../src/access.js";
import {
  D1AccessCredentialBindingResolver,
  D1AccessRegistryAdmin,
  accessCredentialKey,
  accessPrincipalId,
  accessRoleProfile,
  opaqueAccessSpaceId,
} from "../src/access-registry.js";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
  D1Value,
} from "../src/cloudflare-types.js";

const subjectCanary = "raw-access-subject-canary";
const emailCanary = ["email-canary", "example.invalid"].join("@");
const spaceId = `spc-v1:${"a".repeat(64)}`;

function claims(
  overrides?: Partial<CloudflareAccessClaims>,
): CloudflareAccessClaims {
  return {
    iss: "https://synthetic.cloudflareaccess.com",
    aud: "audience",
    sub: subjectCanary,
    exp: 2_000_000_000,
    type: "app",
    iat: 1_999_999_000,
    email: emailCanary,
    space_id: `spc-v1:${"f".repeat(64)}`,
    role: "install-admin",
    capabilities: ["operations:admin"],
    ...overrides,
  };
}

class RowStatement implements D1PreparedStatementLike {
  readonly bindings: D1Value[] = [];

  constructor(private readonly row: unknown) {}

  bind(...values: readonly D1Value[]): D1PreparedStatementLike {
    this.bindings.push(...values);
    return this;
  }

  async first<T>(): Promise<T | null> {
    return this.row as T | null;
  }

  async all<T>(): Promise<D1ResultLike<T>> {
    return { success: true, results: [] };
  }

  async run<T>(): Promise<D1ResultLike<T>> {
    return { success: true, results: [] };
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    return [];
  }
}

function rowDatabase(row: unknown): {
  readonly database: D1DatabaseLike;
  readonly statements: RowStatement[];
} {
  const statements: RowStatement[] = [];
  return {
    statements,
    database: {
      prepare() {
        const statement = new RowStatement(row);
        statements.push(statement);
        return statement;
      },
      async batch<T>(): Promise<readonly D1ResultLike<T>[]> {
        return [];
      },
      async exec() {
        return { count: 0, duration: 0 };
      },
    },
  };
}

function installAdminContext(extraCapability = false) {
  return createSpaceContext({
    spaceId: `spc-v1:${"9".repeat(64)}`,
    principalId: "installation-administrator",
    authority: "admin",
    capabilities: [
      "operations:read",
      "operations:admin",
      ...(extraCapability ? (["memory:read"] as const) : []),
    ],
  });
}

describe("D1 Access space registry security model", () => {
  it("defines five immutable, closed role profiles", () => {
    expect(accessRoleProfile("interactive")).toEqual({
      role: "interactive",
      authority: "interactive",
      capabilities: ["memory:read", "memory:write", "memory:promote"],
    });
    expect(accessRoleProfile("ingest")).toEqual({
      role: "ingest",
      authority: "connector",
      capabilities: ["memory:write", "source:read", "source:manage"],
    });
    expect(accessRoleProfile("session-miner")).toEqual({
      role: "session-miner",
      authority: "session-miner",
      capabilities: ["memory:write"],
    });
    expect(accessRoleProfile("backup")).toEqual({
      role: "backup",
      authority: "admin",
      capabilities: ["backup:read", "backup:write"],
    });
    const installation = accessRoleProfile("install-admin");
    expect(installation).toEqual({
      role: "install-admin",
      authority: "admin",
      capabilities: ["operations:read", "operations:admin"],
    });
    expect(Object.isFrozen(installation)).toBe(true);
    expect(Object.isFrozen(installation.capabilities)).toBe(true);
    expect(
      installation.capabilities.some(
        (capability) =>
          capability.startsWith("memory:") ||
          capability.startsWith("source:") ||
          capability.startsWith("backup:"),
      ),
    ).toBe(false);
  });

  it("domain-separates subjects and exposes only opaque principal identity", async () => {
    const key = await accessCredentialKey({ kind: "human", id: subjectCanary });
    const different = await accessCredentialKey({
      kind: "human",
      id: `other:${subjectCanary}`,
    });
    const service = await accessCredentialKey({
      kind: "service-token",
      id: subjectCanary,
    });
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(different).not.toBe(key);
    expect(service).not.toBe(key);
    expect(key).not.toContain(subjectCanary);
    expect(accessPrincipalId("human", key)).toBe(`access-v1:human:${key}`);
    expect(
      opaqueAccessSpaceId({ bytes: () => new Uint8Array(32).fill(7) }),
    ).toBe(`spc-v1:${"07".repeat(32)}`);
  });

  it("uses only verified sub lookup and derives role, space, and identity from the row", async () => {
    const key = await accessCredentialKey({ kind: "human", id: subjectCanary });
    const { database, statements } = rowDatabase({
      credential_key: key,
      credential_kind: "human",
      space_id: spaceId,
      role: "interactive",
      binding_status: "active",
      binding_revision: 4,
      space_status: "active",
      space_revision: 7,
    });
    const resolved = await new D1AccessCredentialBindingResolver(
      database,
    ).resolve(claims());

    expect(resolved).toEqual({
      principalId: `access-v1:human:${key}`,
      subject: `access-v1:human:${key}`,
      authority: "interactive",
      capabilities: ["memory:read", "memory:write", "memory:promote"],
      spaceId,
    });
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved.capabilities)).toBe(true);
    expect(statements).toHaveLength(1);
    expect(statements[0]?.bindings).toEqual([key, "human"]);
    expect(JSON.stringify(resolved)).not.toContain(subjectCanary);
    expect(JSON.stringify(resolved)).not.toContain(emailCanary);
  });

  it("returns one constant error for missing, disabled-binding, and disabled-space subjects", async () => {
    const key = await accessCredentialKey({ kind: "human", id: subjectCanary });
    const base = {
      credential_key: key,
      credential_kind: "human",
      space_id: spaceId,
      role: "interactive",
      binding_status: "active",
      binding_revision: 1,
      space_status: "active",
      space_revision: 1,
    };
    const rows = [
      null,
      { ...base, binding_status: "disabled" },
      { ...base, space_status: "disabled" },
    ];
    const errors: string[] = [];
    for (const row of rows) {
      try {
        await new D1AccessCredentialBindingResolver(
          rowDatabase(row).database,
        ).resolve(claims());
        throw new Error("expected resolution failure");
      } catch (error) {
        errors.push(String(error));
      }
    }
    expect(new Set(errors)).toEqual(
      new Set(["AccessRegistryError: Access credential is unavailable"]),
    );
    expect(errors.join(" ")).not.toContain(subjectCanary);
    expect(errors.join(" ")).not.toContain(emailCanary);
  });

  it("rejects a non-exact D1 resolution row instead of accepting injected identity data", async () => {
    const key = await accessCredentialKey({ kind: "human", id: subjectCanary });
    const row = {
      credential_key: key,
      credential_kind: "human",
      space_id: spaceId,
      role: "interactive",
      binding_status: "active",
      binding_revision: 1,
      space_status: "active",
      space_revision: 1,
      email: emailCanary,
    };
    await expect(
      new D1AccessCredentialBindingResolver(rowDatabase(row).database).resolve(
        claims(),
      ),
    ).rejects.toThrow("Access registry state is invalid");
  });

  it("requires an exact install-admin context and rejects injected management fields", async () => {
    const database = rowDatabase(null).database;
    expect(
      () => new D1AccessRegistryAdmin(database, installAdminContext(true)),
    ).toThrow("Installation administrator context is required");
    expect(
      () =>
        new D1AccessRegistryAdmin(
          database,
          createSpaceContext({
            spaceId,
            principalId: "interactive",
            authority: "interactive",
            capabilities: ["memory:read"],
          }),
        ),
    ).toThrow("Installation administrator context is required");

    const admin = new D1AccessRegistryAdmin(database, installAdminContext());
    await expect(
      admin.createSpace({
        displayName: "Display only",
        spaceId: `spc-v1:${"4".repeat(64)}`,
      }),
    ).rejects.toThrow("Access registry request is invalid");
    await expect(
      admin.bindCredential({
        credential: { kind: "human", id: subjectCanary },
        spaceId,
        role: "interactive",
        capabilities: ["operations:admin"],
      }),
    ).rejects.toThrow("Access registry request is invalid");
  });

  it("exposes provisioning methods and no content operation surface", () => {
    const methods = Object.getOwnPropertyNames(D1AccessRegistryAdmin.prototype);
    expect(methods).toEqual([
      "constructor",
      "createSpace",
      "adoptSpace",
      "updateSpace",
      "bindCredential",
      "updateCredential",
    ]);
    for (const forbidden of [
      "get",
      "search",
      "read",
      "scan",
      "restore",
      "openReader",
      "inspectJobs",
      "connectorState",
    ]) {
      expect(methods).not.toContain(forbidden);
    }
  });
});
