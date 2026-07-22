import { AuthStateSchema } from "../src/index.js";
import { describe, expect, it } from "vitest";

describe("connector authentication state", () => {
  it("uses one durable reauthorization state without serializing credentials", () => {
    expect(
      AuthStateSchema.parse({
        status: "reauth-required",
        secretRefs: [],
        metadata: { reasonCode: "credential-revoked" },
      }),
    ).toMatchObject({ status: "reauth-required" });
    expect(
      AuthStateSchema.safeParse({
        status: "expired",
        secretRefs: [],
        metadata: {},
      }).success,
    ).toBe(false);
    expect(
      AuthStateSchema.safeParse({
        status: "ready",
        secretRefs: [],
        metadata: {},
        refreshToken: "not-a-wire-field",
      }).success,
    ).toBe(false);
  });
});
