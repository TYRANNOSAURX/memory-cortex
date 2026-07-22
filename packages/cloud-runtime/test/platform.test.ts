import { describe, expect, it } from "vitest";

import { WebCryptoHasher } from "../src/platform.js";

describe("cloud runtime hashing", () => {
  it("matches SHA-256 across fragmented input without a corpus buffer", async () => {
    const chunks = [
      new TextEncoder().encode("a"),
      new TextEncoder().encode("bc"),
      Uint8Array.from({ length: 131_077 }, (_, index) => index % 251),
      new Uint8Array(5 * 1_024 * 1_024).fill(0x5a),
    ];
    const incremental = new WebCryptoHasher().create("sha-256");
    for (const chunk of chunks) {
      incremental.update(chunk);
    }
    const joined = new Uint8Array(
      chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
    );
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const expected = new Uint8Array(
      await crypto.subtle.digest("SHA-256", joined),
    );
    await expect(incremental.digest()).resolves.toBe(
      `sha256:${Array.from(expected, (byte) => byte.toString(16).padStart(2, "0")).join("")}`,
    );
  });

  it("rejects an explicit byte bound and a second digest", async () => {
    const incremental = new WebCryptoHasher(1_024).create("sha-256");
    incremental.update(new Uint8Array(1_024));
    expect(() => incremental.update(Uint8Array.of(1))).toThrow(RangeError);
    await expect(incremental.digest()).resolves.toMatch(
      /^sha256:[a-f0-9]{64}$/u,
    );
    await expect(incremental.digest()).rejects.toThrow(TypeError);
  });
});
