import { describe, expect, it } from "vitest";

import {
  INTERNAL_ENVELOPE_HEADER,
  INTERNAL_SIGNATURE_HEADER,
  buildSignedInternalRequest,
  parseInternalEnvelopeKeyring,
  verifySignedInternalRequest,
  type InternalNoncePersistence,
} from "../src/internal-envelope.js";

class MemoryNonces implements InternalNoncePersistence {
  readonly seen = new Set<string>();

  async consume(nonce: string): Promise<boolean> {
    if (this.seen.has(nonce)) return false;
    this.seen.add(nonce);
    return true;
  }
}

describe("signed edge-to-core envelopes", () => {
  it("binds verified subject, nonce, expiry, route, method, and body", async () => {
    const request = await signedRequest("old", ["old"]);
    const nonces = new MemoryNonces();
    const verified = await verifySignedInternalRequest({
      request: request.clone(),
      keyring: keyring("old", ["old"]),
      nonces,
      nowMs: 10_010,
    });
    expect(verified.credential).toEqual({
      kind: "service-token",
      id: "service-client-one.access",
    });
    expect(verified.expiresAtMs).toBe(40_000);
    expect(verified.nonce).toMatch(/^nonce-v1:[a-f0-9]{64}$/);
    await expect(
      verifySignedInternalRequest({
        request: request.clone(),
        keyring: keyring("old", ["old"]),
        nonces,
        nowMs: 10_011,
      }),
    ).rejects.toMatchObject({ code: "internal-envelope-replayed" });
  });

  it.each(["body", "path", "signature", "envelope"])(
    "rejects %s tampering before replay persistence",
    async (tamper) => {
      const original = await signedRequest("old", ["old"]);
      const headers = new Headers(original.headers);
      let url = original.url;
      let body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
      if (tamper === "body") body = `${body} `;
      if (tamper === "path") url = "https://core.invalid/not-mcp";
      if (tamper === "signature")
        headers.set(
          INTERNAL_SIGNATURE_HEADER,
          `${headers.get(INTERNAL_SIGNATURE_HEADER)}x`,
        );
      if (tamper === "envelope")
        headers.set(
          INTERNAL_ENVELOPE_HEADER,
          `${headers.get(INTERNAL_ENVELOPE_HEADER)}x`,
        );
      const nonces = new MemoryNonces();
      await expect(
        verifySignedInternalRequest({
          request: new Request(url, { method: "POST", headers, body }),
          keyring: keyring("old", ["old"]),
          nonces,
          nowMs: 10_010,
        }),
      ).rejects.toMatchObject({ code: "internal-envelope-invalid" });
      expect(nonces.seen.size).toBe(0);
    },
  );

  it("accepts the prior key during bounded rotation and rejects it after removal", async () => {
    const oldSigned = await signedRequest("old", ["old", "new"]);
    await expect(
      verifySignedInternalRequest({
        request: oldSigned.clone(),
        keyring: keyring("new", ["old", "new"]),
        nonces: new MemoryNonces(),
        nowMs: 10_010,
      }),
    ).resolves.toMatchObject({
      credential: { kind: "service-token", id: "service-client-one.access" },
    });
    await expect(
      verifySignedInternalRequest({
        request: oldSigned.clone(),
        keyring: keyring("new", ["new"]),
        nonces: new MemoryNonces(),
        nowMs: 10_010,
      }),
    ).rejects.toMatchObject({ code: "internal-envelope-invalid" });
  });

  it("strips caller-controlled internal and identity headers", async () => {
    const request = await buildSignedInternalRequest({
      request: new Request("https://edge.invalid/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer leak",
          cookie: "session=leak",
          "x-memory-cortex-trusted-context": "forged",
          [INTERNAL_ENVELOPE_HEADER]: "forged",
          [INTERNAL_SIGNATURE_HEADER]: "forged",
          "content-type": "application/json",
        },
        body: "{}",
      }),
      verifiedCredential: { kind: "human", id: "verified" },
      keyring: keyring("old", ["old"]),
      nowMs: 10_000,
    });
    expect(request.headers.get("authorization")).toBeNull();
    expect(request.headers.get("cookie")).toBeNull();
    expect(request.headers.get("x-memory-cortex-trusted-context")).toBeNull();
    expect(request.headers.get(INTERNAL_ENVELOPE_HEADER)).not.toBe("forged");
    expect(request.headers.get(INTERNAL_SIGNATURE_HEADER)).not.toBe("forged");
  });
});

async function signedRequest(active: string, keys: readonly string[]) {
  return buildSignedInternalRequest({
    request: new Request("https://core.invalid/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    }),
    verifiedCredential: {
      kind: "service-token",
      id: "service-client-one.access",
    },
    keyring: keyring(active, keys),
    nowMs: 10_000,
  });
}

function keyring(active: string, ids: readonly string[]) {
  return parseInternalEnvelopeKeyring(
    JSON.stringify({
      version: 1,
      keys: ids.map((id, index) => ({
        id,
        key: base64Url(Uint8Array.from({ length: 32 }, () => index + 1)),
      })),
    }),
    active,
  );
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}
