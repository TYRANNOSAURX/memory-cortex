import { describe, expect, it } from "vitest";

import {
  executeRemoteBackup,
  type InstalledRuntimeConfig,
  type PersistentCredentialPort,
} from "../src/index.js";

class Credentials implements PersistentCredentialPort {
  readonly value = new TextEncoder().encode(
    JSON.stringify({
      clientId: "fixture-client-id",
      clientSecret: "fixture-client-secret-value",
    }),
  );

  async put(): Promise<void> {}
  async get(): Promise<Uint8Array> {
    return this.value.slice();
  }
  async delete(): Promise<void> {}
}

const runtime: InstalledRuntimeConfig = {
  format: "memory-cortex/runtime-config",
  version: 2,
  accessDomain: "memory.example.test",
  installId: "backup-test",
  endpoint: "https://memory.example.test/mcp",
  profile: "exact-only",
  spaces: [
    {
      key: "space-1",
      displayName: "Primary",
      credentialKeys: {
        interactive: "interactive-key",
        backup: "backup-key",
        installAdmin: "admin-key",
      },
    },
  ],
};

describe("remote backup client", () => {
  it("uses only the space backup identity and accepts a fixed create receipt", async () => {
    const requests: Request[] = [];
    const result = await executeRemoteBackup({
      runtime,
      spaceKey: "space-1",
      action: "create",
      credentials: new Credentials(),
      fetch: async (input, init) => {
        requests.push(new Request(input, init));
        return Response.json({
          format: "memory-cortex/backup-result",
          version: 1,
          action: "create",
          backupId: "backup:fixture",
          manifestObjectKey: "backups/fixture/manifest.json",
          records: 12,
          storedBytes: 4_096,
          chainHead: `sha256:${"a".repeat(64)}`,
        });
      },
    });
    expect(result).toMatchObject({ action: "create", records: 12 });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      "https://memory.example.test/backups/v1/execute",
    );
    expect(requests[0]?.headers.get("CF-Access-Client-ID")).toBe(
      "fixture-client-id",
    );
  });

  it("rejects redirects, oversized responses, and receipt shape changes", async () => {
    const options = {
      runtime,
      spaceKey: "space-1",
      action: "verify-latest" as const,
      credentials: new Credentials(),
    };
    await expect(
      executeRemoteBackup({
        ...options,
        fetch: async () => new Response(null, { status: 302 }),
      }),
    ).rejects.toMatchObject({ code: "verification-failed" });
    await expect(
      executeRemoteBackup({
        ...options,
        fetch: async () =>
          new Response("{}", { headers: { "content-length": "999999" } }),
      }),
    ).rejects.toMatchObject({ code: "verification-failed" });
    await expect(
      executeRemoteBackup({
        ...options,
        fetch: async () => Response.json({ ok: true }),
      }),
    ).rejects.toMatchObject({ code: "verification-failed" });
  });

  it("honors a caller-supplied finite timeout", async () => {
    await expect(
      executeRemoteBackup({
        runtime,
        spaceKey: "space-1",
        action: "verify-latest",
        credentials: new Credentials(),
        timeoutMs: 100,
        fetch: async (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new Error("synthetic timeout")),
              { once: true },
            );
          }),
      }),
    ).rejects.toMatchObject({ code: "verification-failed" });
  });
});
