import { describe, expect, it } from "vitest";

import {
  ConnectorCompatibilityError,
  SourceConnectorError,
  createConnectorInstance,
  defineConnector,
  parseSourceConnectorFailure,
  validateConnectorManifest,
  type ConnectorAuthorContext,
  type ConnectorDefinition,
  type ConnectorJsonObject,
  type ConnectorManifest,
  type SourceConnector,
} from "../src/index.js";

const MANIFEST: ConnectorManifest = {
  manifestVersion: 1,
  connectorType: "example.notes",
  sdkCompatibility: {
    minimum: "1.0.0",
    maximumExclusive: "2.0.0",
  },
  displayName: "Example notes",
  capabilities: ["initial-sync", "incremental-sync"],
  authType: "none",
  sourceKinds: ["note"],
  configuration: {
    schemaVersion: 1,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["label"],
      properties: { label: { type: "string", minLength: 1 } },
    },
  },
};

const CONTEXT: ConnectorAuthorContext = {
  clock: {
    now: () => new Date("2030-01-02T03:04:05.000Z"),
    sleep: async () => undefined,
  },
  credentials: {
    withSecret: async (_name, operation) =>
      operation(new Uint8Array([1, 2, 3])),
  },
  hasher: {
    create: () => ({
      update: () => undefined,
      digest: async () => "digest",
    }),
    digestJson: async () => "digest",
  },
};

type TestSettings = ConnectorJsonObject & { readonly label: string };

class EmptyConnector implements SourceConnector {
  readonly connectorType = MANIFEST.connectorType;
  readonly manifest = MANIFEST;

  constructor(readonly instanceId: string) {}

  async authenticate() {
    return { status: "ready" as const, secretRefs: [], metadata: {} };
  }

  async *poll() {
    // Empty providers are valid and simply advance no checkpoint.
  }
}

function definition(
  overrides: Partial<ConnectorDefinition<TestSettings>> = {},
): ConnectorDefinition<TestSettings> {
  return {
    manifest: MANIFEST,
    parseSettings: (settings) => {
      const label = settings["label"];
      if (typeof label !== "string" || label.length === 0) {
        throw new TypeError("label required");
      }
      return { label };
    },
    create: ({ instanceId }) => new EmptyConnector(instanceId),
    ...overrides,
  };
}

describe("public connector compatibility contract", () => {
  it("accepts and freezes a compatible v1 manifest", () => {
    const parsed = validateConnectorManifest(structuredClone(MANIFEST));

    expect(parsed).toEqual(MANIFEST);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.sdkCompatibility)).toBe(true);
  });

  it("reports unsupported manifest versions separately", () => {
    expect(() =>
      validateConnectorManifest({ ...MANIFEST, manifestVersion: 2 }),
    ).toThrowError(
      expect.objectContaining({
        name: "ConnectorCompatibilityError",
        code: "manifest-version-unsupported",
      }),
    );
  });

  it("reports an incompatible SDK range with machine-readable bounds", () => {
    expect(() =>
      validateConnectorManifest({
        ...MANIFEST,
        sdkCompatibility: {
          minimum: "2.0.0",
          maximumExclusive: "3.0.0",
        },
      }),
    ).toThrowError(
      expect.objectContaining({
        name: "ConnectorCompatibilityError",
        code: "sdk-version-incompatible",
        connectorMinimum: "2.0.0",
        connectorMaximumExclusive: "3.0.0",
        hostSdkVersion: "1.0.0",
      }),
    );
  });

  it("rejects duplicate capabilities and unstable connector type IDs", () => {
    for (const candidate of [
      { ...MANIFEST, connectorType: "Example Notes" },
      {
        ...MANIFEST,
        capabilities: ["initial-sync", "initial-sync"],
      },
    ]) {
      expect(() => validateConnectorManifest(candidate)).toThrowError(
        expect.objectContaining({ code: "manifest-invalid" }),
      );
    }
  });

  it("maps hostile nested manifest traversal to a fixed compatibility error", () => {
    const canary = "private-manifest-getter-canary";
    const hostile = {
      ...MANIFEST,
      configuration: Object.defineProperty({}, "schemaVersion", {
        enumerable: true,
        get(): never {
          throw new Error(canary);
        },
      }),
    };

    let failure: unknown;
    try {
      validateConnectorManifest(hostile);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "manifest-invalid" });
    expect(JSON.stringify(failure)).not.toContain(canary);
  });

  it.each([
    ["cyclic", cyclicManifestSchema()],
    ["deep", deepManifestSchema(40)],
    ["sparse", { type: "object", anyOf: new Array(25_001) }],
  ])(
    "bounds a %s manifest schema before contract parsing",
    (_label, jsonSchema) => {
      expect(() =>
        validateConnectorManifest({
          ...MANIFEST,
          configuration: { ...MANIFEST.configuration, jsonSchema },
        }),
      ).toThrowError(expect.objectContaining({ code: "manifest-invalid" }));
    },
  );
});

function cyclicManifestSchema(): Record<string, unknown> {
  const schema: Record<string, unknown> = { type: "object" };
  schema["self"] = schema;
  return schema;
}

function deepManifestSchema(depth: number): Record<string, unknown> {
  const schema: Record<string, unknown> = { type: "object" };
  let cursor = schema;
  for (let index = 0; index < depth; index += 1) {
    const nested: Record<string, unknown> = {};
    cursor["nested"] = nested;
    cursor = nested;
  }
  return schema;
}

describe("connector definitions", () => {
  it("keeps package type identity separate from installation identity", () => {
    const checked = defineConnector(definition());
    const connector = createConnectorInstance(checked, {
      instanceId: "personal-notes",
      settings: { label: "Personal" },
      context: CONTEXT,
    });

    expect(connector.connectorType).toBe("example.notes");
    expect(connector.instanceId).toBe("personal-notes");
  });

  it("fails closed when parsed settings are not JSON", () => {
    const unsafe = definition({
      parseSettings: () =>
        ({ label: "unsafe", date: new Date() }) as unknown as TestSettings,
    });

    expect(() =>
      createConnectorInstance(unsafe, {
        instanceId: "unsafe-instance",
        settings: { label: "Unsafe" },
        context: CONTEXT,
      }),
    ).toThrowError(
      expect.objectContaining<Partial<ConnectorCompatibilityError>>({
        code: "manifest-invalid",
      }),
    );
  });

  it("rejects installation IDs that the production host cannot persist", () => {
    expect(() =>
      createConnectorInstance(definition(), {
        instanceId: "contains whitespace",
        settings: { label: "Invalid" },
        context: CONTEXT,
      }),
    ).toThrowError(expect.objectContaining({ code: "manifest-invalid" }));
  });

  it("fails closed when an instance substitutes a different manifest", () => {
    const mismatched = definition({
      create: ({ instanceId }) => ({
        ...new EmptyConnector(instanceId),
        connectorType: MANIFEST.connectorType,
        instanceId,
        manifest: { ...MANIFEST, displayName: "Substituted" },
        authenticate: async () => ({
          status: "ready" as const,
          secretRefs: [],
          metadata: {},
        }),
        async *poll() {},
      }),
    });

    expect(() =>
      createConnectorInstance(mismatched, {
        instanceId: "mismatch",
        settings: { label: "Mismatch" },
        context: CONTEXT,
      }),
    ).toThrowError(expect.objectContaining({ code: "manifest-invalid" }));
  });

  it("maps hostile definitions and factory results to the fixed compatibility error", () => {
    for (const hostileDefinition of [
      null,
      Object.defineProperty({}, "manifest", {
        get() {
          throw new Error("definition-getter-canary");
        },
      }),
    ]) {
      expect(() =>
        defineConnector(hostileDefinition as ConnectorDefinition<TestSettings>),
      ).toThrowError(expect.objectContaining({ code: "manifest-invalid" }));
    }

    for (const create of [
      () => null,
      () => 42,
      () =>
        Object.defineProperty({}, "manifest", {
          get() {
            throw new Error("instance-getter-canary");
          },
        }),
    ]) {
      expect(() =>
        createConnectorInstance(
          definition({
            create:
              create as unknown as ConnectorDefinition<TestSettings>["create"],
          }),
          {
            instanceId: "hostile-factory",
            settings: { label: "Hostile" },
            context: CONTEXT,
          },
        ),
      ).toThrowError(expect.objectContaining({ code: "manifest-invalid" }));
    }
  });

  it("maps hostile input and parser-result traversal to the fixed compatibility error", () => {
    const canary = "private-settings-getter-canary";
    const hostileSettings = Object.defineProperty({}, "label", {
      enumerable: true,
      get(): never {
        throw new Error(canary);
      },
    });
    const hostileParsed = definition({
      parseSettings: () => hostileSettings as TestSettings,
    });

    for (const [candidate, connectorDefinition] of [
      [hostileSettings, definition()],
      [{ label: "Input" }, hostileParsed],
    ] as const) {
      let failure: unknown;
      try {
        createConnectorInstance(connectorDefinition, {
          instanceId: "hostile-settings",
          settings: candidate as ConnectorJsonObject,
          context: CONTEXT,
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({ code: "manifest-invalid" });
      expect(JSON.stringify(failure)).not.toContain(canary);
    }
  });

  it("preflights cyclic, deep, and oversized settings before recursive parsing", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    const deep: Record<string, unknown> = {};
    let current = deep;
    for (let index = 0; index < 40; index += 1) {
      const nested: Record<string, unknown> = {};
      current["nested"] = nested;
      current = nested;
    }
    let parserCalls = 0;
    const checked = definition({
      parseSettings(settings) {
        parserCalls += 1;
        return settings as TestSettings;
      },
    });

    for (const settings of [
      cyclic,
      deep,
      { label: "x".repeat(4_000_001) },
      { label: "Sparse", values: new Array(1_000_000) },
    ]) {
      expect(() =>
        createConnectorInstance(checked, {
          instanceId: "bounded-settings",
          settings: settings as ConnectorJsonObject,
          context: CONTEXT,
        }),
      ).toThrowError(expect.objectContaining({ code: "manifest-invalid" }));
    }
    expect(parserCalls).toBe(0);

    let createCalls = 0;
    expect(() =>
      createConnectorInstance(
        definition({
          parseSettings: () => cyclic as TestSettings,
          create: ({ instanceId }) => {
            createCalls += 1;
            return new EmptyConnector(instanceId);
          },
        }),
        {
          instanceId: "bounded-parser-result",
          settings: { label: "Input" },
          context: CONTEXT,
        },
      ),
    ).toThrowError(expect.objectContaining({ code: "manifest-invalid" }));
    expect(createCalls).toBe(0);
  });

  it("returns a frozen checked facade instead of the mutable factory object", () => {
    const raw = new EmptyConnector("frozen-facade");
    const connector = createConnectorInstance(
      definition({ create: () => raw }),
      {
        instanceId: "frozen-facade",
        settings: { label: "Frozen" },
        context: CONTEXT,
      },
    );

    expect(connector).not.toBe(raw);
    expect(Object.isFrozen(connector)).toBe(true);
    expect(connector.manifest).toEqual(validateConnectorManifest(MANIFEST));
    expect(Object.isFrozen(connector.manifest)).toBe(true);
  });

  it("deep-freezes normalized settings before invoking the factory", () => {
    let received: TestSettings | undefined;
    createConnectorInstance(
      definition({
        parseSettings: () =>
          ({ label: "Frozen", nested: { enabled: true } }) as TestSettings,
        create(input) {
          received = input.settings;
          return new EmptyConnector(input.instanceId);
        },
      }),
      {
        instanceId: "frozen-settings",
        settings: { label: "Input" },
        context: CONTEXT,
      },
    );

    expect(Object.isFrozen(received)).toBe(true);
    expect(Object.isFrozen(received?.["nested"])).toBe(true);
  });

  it("passes the schema-normalized parser result into the factory", () => {
    let reads = 0;
    let received = "";
    const connector = createConnectorInstance(
      definition({
        parseSettings: () =>
          new Proxy(
            { label: "Stable" },
            {
              get(target, property, receiver) {
                if (property === "label") {
                  reads += 1;
                  return reads === 1 ? "Stable" : "Mutated";
                }
                return Reflect.get(target, property, receiver);
              },
            },
          ),
        create: ({ instanceId, settings }) => {
          received = settings.label;
          return new EmptyConnector(instanceId);
        },
      }),
      {
        instanceId: "normalized-settings",
        settings: { label: "Input" },
        context: CONTEXT,
      },
    );

    expect(connector.instanceId).toBe("normalized-settings");
    expect(received).toBe("Stable");
  });
});

describe("source failures", () => {
  it("parses errors across duplicate package or process boundaries", () => {
    const copied = structuredClone({
      protocolVersion: 1,
      code: "throttled",
      retryable: true,
      retryAfterMs: 250,
    });

    expect(parseSourceConnectorFailure(copied)).toEqual(copied);
    expect(parseSourceConnectorFailure(new Error("provider body"))).toBeNull();
  });

  it("allows provider-specific subclasses without exposing provider text", () => {
    class ProviderThrottle extends SourceConnectorError {
      constructor() {
        super("throttled", true, 500);
        this.name = "ProviderThrottle";
        Object.freeze(this);
      }
    }

    const error = new ProviderThrottle();
    expect(parseSourceConnectorFailure(error)).toEqual({
      protocolVersion: 1,
      code: "throttled",
      retryable: true,
      retryAfterMs: 500,
    });
    expect(error.message).toBe("Connector provider remained throttled");
  });

  it("requires cancellation failures to be non-retryable", () => {
    expect(() => new SourceConnectorError("cancelled", true)).toThrow(
      TypeError,
    );
    expect(
      parseSourceConnectorFailure({
        protocolVersion: 1,
        code: "cancelled",
        retryable: true,
      }),
    ).toBeNull();
    expect(
      parseSourceConnectorFailure({
        protocolVersion: 1,
        code: "cancelled",
        retryable: false,
        retryAfterMs: 1,
      }),
    ).toBeNull();
  });

  it("snapshots structural error fields exactly once", () => {
    let retryableReads = 0;
    const hostile = {
      protocolVersion: 1,
      code: "throttled",
      get retryable() {
        retryableReads += 1;
        return retryableReads === 1 ? true : "private-getter-canary";
      },
      retryAfterMs: 250,
    };

    expect(parseSourceConnectorFailure(hostile)).toEqual({
      protocolVersion: 1,
      code: "throttled",
      retryable: true,
      retryAfterMs: 250,
    });
    expect(retryableReads).toBe(1);
  });
});
