import { describe, expect, it } from "vitest";

import {
  MAX_SUPPORT_BUNDLE_BYTES,
  buildSupportBundle,
  parseSupportBundle,
  serializeSupportBundle,
} from "../src/support-bundle.js";

describe("support bundle", () => {
  it("projects deterministic bounded diagnostic aggregates", () => {
    const input = {
      doctor: {
        status: "degraded",
        checks: [
          { id: "ledger", status: "healthy", code: "chain-valid" },
          { id: "vector", status: "degraded", code: "index-delayed" },
        ],
      },
      versions: { cli: "1.2.3", protocol: 1, stateSchema: 4 },
      flags: {
        cloudConfigured: true,
        schedulerEnabled: true,
        semanticEnabled: false,
      },
      counts: { configuredConnectors: 2, configuredSpaces: 1 },
    };
    const first = buildSupportBundle(input);
    const second = buildSupportBundle({
      ...input,
      doctor: {
        ...input.doctor,
        checks: [...input.doctor.checks].reverse(),
      },
    });
    const serialized = serializeSupportBundle(first);

    expect(first).toEqual({
      format: "memory-cortex/support-bundle",
      version: 1,
      doctor: {
        status: "degraded",
        checks: { total: 2, healthy: 1, degraded: 1, unavailable: 0 },
      },
      versions: { cli: "1.2.3", protocol: 1, stateSchema: 4 },
      flags: {
        cloudConfigured: true,
        schedulerEnabled: true,
        semanticEnabled: false,
      },
      counts: { configuredConnectors: 2, configuredSpaces: 1 },
    });
    expect(serializeSupportBundle(second)).toBe(serialized);
    expect(new TextEncoder().encode(serialized).byteLength).toBeLessThanOrEqual(
      MAX_SUPPORT_BUNDLE_BYTES,
    );
    expect(parseSupportBundle(serialized)).toEqual(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.doctor.checks)).toBe(true);
  });

  it("cannot emit secrets, paths, emails, hostnames, or opaque identifiers", () => {
    const secret = `api-key-${"s".repeat(32)}`;
    const path = "/private/synthetic/config.json";
    const email = ["operator", "invalid.example"].join("@");
    const hostname = "internal.invalid.example";
    const identifier = "install-opaque-identifier-123456789";
    const bundle = buildSupportBundle({
      doctor: {
        status: "degraded",
        checks: [
          { id: identifier, status: "healthy", code: hostname },
          { id: "provider", status: "degraded", code: secret },
        ],
      },
      versions: { cli: "1.0.0", protocol: 1, stateSchema: 1 },
      flags: {
        cloudConfigured: true,
        schedulerEnabled: false,
        semanticEnabled: false,
      },
      counts: { configuredConnectors: 1, configuredSpaces: 1 },
    });
    const serialized = serializeSupportBundle(bundle);
    for (const canary of [secret, path, email, hostname, identifier])
      expect(serialized).not.toContain(canary);

    expect(() =>
      buildSupportBundle({
        doctor: {
          status: "healthy",
          checks: [
            {
              id: "ledger",
              status: "healthy",
              code: "ready",
              providerException: secret,
              path,
              email,
            },
          ],
        },
        versions: { cli: "1.0.0", protocol: 1, stateSchema: 1 },
        flags: {
          cloudConfigured: true,
          schedulerEnabled: false,
          semanticEnabled: false,
        },
        counts: { configuredConnectors: 0, configuredSpaces: 1 },
      }),
    ).toThrow("Support bundle input is invalid");
  });

  it("rejects arbitrary keys, invalid aggregates, unstable versions, and oversized wire data", () => {
    const valid = buildSupportBundle({
      doctor: {
        status: "healthy",
        checks: [{ id: "ledger", status: "healthy", code: "ready" }],
      },
      versions: { cli: "1.0.0", protocol: 1, stateSchema: 1 },
      flags: {
        cloudConfigured: true,
        schedulerEnabled: false,
        semanticEnabled: false,
      },
      counts: { configuredConnectors: 0, configuredSpaces: 1 },
    });
    expect(() =>
      buildSupportBundle({
        doctor: {
          status: "healthy",
          checks: [{ id: "ledger", status: "healthy", code: "ready" }],
        },
        versions: { cli: "1.0.0-private", protocol: 1, stateSchema: 1 },
        flags: {
          cloudConfigured: true,
          schedulerEnabled: false,
          semanticEnabled: false,
        },
        counts: { configuredConnectors: 0, configuredSpaces: 1 },
      }),
    ).toThrow("Support bundle input is invalid");
    expect(() =>
      serializeSupportBundle({ ...valid, rawConfig: { account: "hidden" } }),
    ).toThrow("Support bundle input is invalid");
    expect(() =>
      parseSupportBundle(
        JSON.stringify({
          ...valid,
          doctor: {
            status: "healthy",
            checks: { total: 2, healthy: 1, degraded: 0, unavailable: 0 },
          },
        }),
      ),
    ).toThrow("Support bundle is invalid");
    expect(() =>
      parseSupportBundle("x".repeat(MAX_SUPPORT_BUNDLE_BYTES + 1)),
    ).toThrow("Support bundle is invalid");
  });
});
