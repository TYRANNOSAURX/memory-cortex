import { describe, expect, it } from "vitest";

import type {
  ConnectorAuthorContext,
  ConnectorCancellationSignal,
  ConnectorDefinition,
  ConnectorJsonObject,
  ConnectorManifest,
  SourceConnector,
  SourcePage,
} from "../src/index.js";
import { createConnectorInstance } from "../src/index.js";
import { MockConnectorHost, MockConnectorHostError } from "../src/testing.js";

const INSTANCE_ID = "mock-host-instance";
const OBSERVED_AT = "2030-01-02T03:04:05.000Z";
const MANIFEST: ConnectorManifest = {
  manifestVersion: 1,
  connectorType: "example.mock-host",
  sdkCompatibility: { minimum: "1.0.0", maximumExclusive: "2.0.0" },
  displayName: "Mock host fixture",
  capabilities: ["initial-sync", "incremental-sync"],
  authType: "none",
  sourceKinds: ["note"],
  configuration: { schemaVersion: 1, jsonSchema: { type: "object" } },
};
const AUTHOR_CONTEXT: ConnectorAuthorContext = {
  clock: {
    now: () => new Date(OBSERVED_AT),
    sleep: async () => undefined,
  },
  credentials: {
    withSecret: async (_name, operation) =>
      operation(new Uint8Array([1, 2, 3])),
  },
  hasher: {
    create: () => ({
      update: () => undefined,
      digest: async () => "mock-host-digest",
    }),
    digestJson: async () => "mock-host-digest",
  },
};

describe("standalone mock host", () => {
  it("maps hostile connector traversal to the fixed mock-host error", () => {
    const canary = "private-identity-getter-canary";
    for (const property of [
      "manifest",
      "connectorType",
      "instanceId",
      "authenticate",
      "poll",
    ] as const) {
      const hostile = Object.defineProperty(
        { ...sourceConnector(() => pages([])) },
        property,
        {
          enumerable: true,
          get(): never {
            throw new Error(canary);
          },
        },
      );
      let failure: unknown;
      try {
        new MockConnectorHost(hostile as SourceConnector);
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({ code: "page-invalid" });
      expect(JSON.stringify(failure)).not.toContain(canary);
    }
  });

  it("rejects a changed page ID for the same replayed cursor transition", async () => {
    let polls = 0;
    const connector = sourceConnector(() => {
      polls += 1;
      return pages([page(`page-attempt-${polls}`)]);
    });
    const host = new MockConnectorHost(connector);

    await expect(
      host.run({ crashAfterApplyAtSequence: 0 }),
    ).rejects.toMatchObject({ code: "injected-crash" });
    await expect(host.run()).rejects.toEqual(
      expect.objectContaining<Partial<MockConnectorHostError>>({
        code: "page-invalid",
      }),
    );
  });

  it("rejects a connector that skips an applied but uncommitted page after a crash", async () => {
    let polls = 0;
    const first = pageAt(0, "page-zero");
    const later = pageAt(1, "page-one");
    const connector = sourceConnector(() => {
      polls += 1;
      return pages(polls === 1 ? [first, later] : [later]);
    });
    const host = new MockConnectorHost(connector);

    await expect(
      host.run({ crashAfterApplyAtSequence: 0 }),
    ).rejects.toMatchObject({ code: "injected-crash" });
    await expect(host.run()).rejects.toMatchObject({ code: "page-invalid" });
    expect(host.checkpoint).toBeNull();
  });

  it("requires exact pending-page replay from a fresh connector instance", async () => {
    const first = new MockConnectorHost(
      sourceConnector(() => pages([page("constructor-page-one")])),
    );
    await expect(
      first.run({ crashAfterApplyAtSequence: 0 }),
    ).rejects.toMatchObject({ code: "injected-crash" });

    const restarted = first.restart(
      sourceConnector(() => pages([page("constructor-page-two")])),
    );
    await expect(restarted.run()).rejects.toMatchObject({
      code: "page-invalid",
    });
    expect(restarted.checkpoint).toBeNull();
  });

  it("rejects cross-instance and cross-connector state transplants", async () => {
    const original = sourceConnector((cursor) =>
      pages(cursor === null ? [page("durable-page")] : []),
    );
    const host = new MockConnectorHost(original);
    await host.run();

    expect(() => host.restart(original)).toThrowError(
      expect.objectContaining({ code: "page-invalid" }),
    );
    expect(() =>
      host.restart({
        ...sourceConnector(() => pages([])),
        instanceId: "different-instance",
      }),
    ).toThrowError(expect.objectContaining({ code: "page-invalid" }));
    expect(() =>
      host.restart({
        ...sourceConnector(() => pages([])),
        manifest: { ...MANIFEST, displayName: "Different manifest" },
      }),
    ).toThrowError(expect.objectContaining({ code: "page-invalid" }));
    expect(() =>
      host.restart({
        ...sourceConnector(() => pages([])),
        connectorType: "example.other-connector",
        manifest: {
          ...MANIFEST,
          connectorType: "example.other-connector",
        },
      }),
    ).toThrowError(expect.objectContaining({ code: "page-invalid" }));
  });

  it("requires a genuinely fresh helper-created runtime for restart", async () => {
    const reusable = sourceConnector((cursor) =>
      pages(cursor === null ? [page("freshness-page")] : []),
    );
    const reusedDefinition = connectorDefinition(() => reusable);
    const reusedFirst = createConnectorInstance(reusedDefinition, {
      instanceId: INSTANCE_ID,
      settings: {},
      context: AUTHOR_CONTEXT,
    });
    const reusedHost = new MockConnectorHost(reusedFirst);
    await reusedHost.run();

    const reusedFacade = createConnectorInstance(reusedDefinition, {
      instanceId: INSTANCE_ID,
      settings: {},
      context: AUTHOR_CONTEXT,
    });
    expect(reusedFacade).not.toBe(reusedFirst);
    expect(() => reusedHost.restart(reusedFacade)).toThrowError(
      expect.objectContaining({ code: "page-invalid" }),
    );
    expect(() => reusedHost.restart({ ...reusedFacade })).toThrowError(
      expect.objectContaining({ code: "page-invalid" }),
    );

    const freshDefinition = connectorDefinition(() =>
      sourceConnector((cursor) =>
        pages(cursor === null ? [page("freshness-page")] : []),
      ),
    );
    const freshFirst = createConnectorInstance(freshDefinition, {
      instanceId: INSTANCE_ID,
      settings: {},
      context: AUTHOR_CONTEXT,
    });
    const freshHost = new MockConnectorHost(freshFirst);
    await freshHost.run();
    const freshRestart = freshHost.restart(
      createConnectorInstance(freshDefinition, {
        instanceId: INSTANCE_ID,
        settings: {},
        context: AUTHOR_CONTEXT,
      }),
    );

    expect(freshRestart.checkpoint).toEqual(freshHost.checkpoint);
    expect(freshRestart.documents()).toEqual(freshHost.documents());
  });

  it("enforces no-auth secret-reference and uniqueness rules", async () => {
    const secretRef = {
      connectorInstanceId: INSTANCE_ID,
      provider: "synthetic",
      credentialVersion: 1,
      name: "password",
    };
    const connector = sourceConnector(
      () => pages([]),
      async () => ({
        status: "ready",
        secretRefs: [secretRef, secretRef],
        metadata: {},
      }),
    );

    await expect(
      new MockConnectorHost(connector).authenticate(),
    ).rejects.toMatchObject({ code: "authentication-invalid" });
  });

  it("maps hostile authentication state getters to the fixed mock-host error", async () => {
    const canary = "private-auth-state-getter-canary";
    const connector = sourceConnector(
      () => pages([]),
      async () =>
        Object.defineProperty({ status: "ready", secretRefs: [] }, "metadata", {
          enumerable: true,
          get(): never {
            throw new Error(canary);
          },
        }) as never,
    );

    let failure: unknown;
    try {
      await new MockConnectorHost(connector).authenticate();
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "authentication-invalid" });
    expect(JSON.stringify(failure)).not.toContain(canary);
  });

  it("snapshots a changing page getter exactly once", async () => {
    const canary = "private-page-getter-canary";
    const valid = page("hostile-page");
    let checkpointReads = 0;
    const hostile = Object.defineProperty(
      { events: valid.events },
      "checkpoint",
      {
        enumerable: true,
        get() {
          checkpointReads += 1;
          if (checkpointReads > 1) throw new Error(canary);
          return valid.checkpoint;
        },
      },
    ) as SourcePage;

    await expect(
      new MockConnectorHost(sourceConnector(() => pages([hostile]))).run(),
    ).resolves.toMatchObject({ pagesApplied: 1 });
    expect(checkpointReads).toBe(1);
  });

  it("rejects sparse page containers before broad traversal", async () => {
    const valid = page("sparse-page");
    const event = valid.events[0];
    if (event?.type !== "upsert") throw new Error("invalid fixture");
    const sparse = {
      ...valid,
      events: [
        {
          ...event,
          document: {
            ...event.document,
            metadata: { sparse: new Array(1_000_000) },
          },
        },
      ],
    } as SourcePage;

    await expect(
      new MockConnectorHost(sourceConnector(() => pages([sparse]))).run(),
    ).rejects.toMatchObject({ code: "page-too-large" });
  });

  it("does not apply a page when cancellation occurs during validation", async () => {
    const cancellation = new CancellationController();
    const valid = page("cancel-during-validation");
    const hostile = Object.defineProperty(
      { checkpoint: valid.checkpoint },
      "events",
      {
        enumerable: true,
        get() {
          cancellation.cancel();
          return valid.events;
        },
      },
    ) as SourcePage;
    const host = new MockConnectorHost(sourceConnector(() => pages([hostile])));

    await expect(host.run({ cancellation })).rejects.toMatchObject({
      code: "cancelled",
    });
    expect(host.documents()).toEqual([]);
    expect(host.checkpoint).toBeNull();
  });
});

class CancellationController implements ConnectorCancellationSignal {
  #cancelled = false;
  readonly #pending: Promise<void>;
  #resolve!: () => void;

  constructor() {
    this.#pending = new Promise<void>((resolve) => {
      this.#resolve = resolve;
    });
  }

  get cancelled(): boolean {
    return this.#cancelled;
  }

  wait(): Promise<void> {
    return this.#pending;
  }

  cancel(): void {
    if (this.#cancelled) return;
    this.#cancelled = true;
    this.#resolve();
  }
}

function sourceConnector(
  poll: SourceConnector["poll"],
  authenticate: SourceConnector["authenticate"] = async () => ({
    status: "ready",
    secretRefs: [],
    metadata: {},
  }),
): SourceConnector {
  return {
    connectorType: MANIFEST.connectorType,
    instanceId: INSTANCE_ID,
    manifest: MANIFEST,
    authenticate,
    poll,
  };
}

function connectorDefinition(
  create: () => SourceConnector,
): ConnectorDefinition<ConnectorJsonObject> {
  return {
    manifest: MANIFEST,
    parseSettings: (settings) => settings,
    create,
  };
}

function page(pageId: string): SourcePage {
  return pageAt(0, pageId);
}

function pageAt(sequence: number, pageId: string): SourcePage {
  return {
    events: [
      {
        type: "upsert",
        revision: `revision-${sequence}`,
        document: {
          external_id: `note-${sequence}`,
          source: "synthetic",
          timestamp: OBSERVED_AT,
          body: "Synthetic note",
          metadata: {},
        },
      },
    ],
    checkpoint: {
      connectorId: INSTANCE_ID,
      cursor: {
        connectorId: INSTANCE_ID,
        position: { offset: sequence + 1 },
        sequence,
      },
      pageId,
      eventCount: 1,
      observedAt: OBSERVED_AT,
    },
  };
}

async function* pages(
  values: readonly SourcePage[],
): AsyncIterable<SourcePage> {
  for (const value of values) yield value;
}
