import { describe, expect, it } from "vitest";

import {
  SourceConnectorError,
  SourcePageSchema,
  type ConnectorClock as Clock,
  type ConnectorCursor,
  type ConnectorHasher as Hasher,
  type ConnectorIncrementalHasher as IncrementalHasher,
  type ConnectorJsonValue as JsonValue,
  type SourcePage,
} from "@memory-cortex/connector-sdk";

import {
  IMAP_CONNECTOR_MANIFEST,
  ImapMailConnector,
  type ImapCancellationSignal,
  type ImapClient,
  type ImapConnectRequest,
  type ImapConnectorConfig,
  type ImapCredential,
  type ImapDeleteBatchApproval,
  type ImapDeleteBatchProposal,
  type ImapFolderSnapshot,
  type ImapIncrementalPage,
  type ImapIncrementalPageRequest,
  type ImapInitialPage,
  type ImapInitialPageRequest,
  type ImapMessage,
  type ImapMimePart,
  type ImapOperationContext,
  type ImapSecurityState,
  type ImapSecretProvider,
  type ImapSession,
} from "../src/index.js";
import { cancelMimeTree } from "../src/mime.js";

const OBSERVED_AT = "2026-01-15T12:00:00.000Z";
const CAPABILITIES = ["IMAP4rev1", "UIDPLUS", "CONDSTORE", "QRESYNC"];
const NEVER_CANCELLED: ImapCancellationSignal = {
  cancelled: false,
  wait: () => new Promise<void>(() => undefined),
};

class TestClock implements Clock {
  readonly backoffs: number[] = [];
  #instant = OBSERVED_AT;

  constructor(instant = OBSERVED_AT) {
    this.#instant = instant;
  }

  now(): Date {
    return new Date(this.#instant);
  }

  sleep(milliseconds: number): Promise<void> {
    if (milliseconds === 30_000) return new Promise(() => undefined);
    this.backoffs.push(milliseconds);
    return Promise.resolve();
  }
}

class BlockingBackoffClock extends TestClock {
  override sleep(_milliseconds: number): Promise<void> {
    return new Promise<void>(() => undefined);
  }
}

class RejectingBackoffClock extends TestClock {
  override sleep(milliseconds: number): Promise<void> {
    if (milliseconds === 30_000) return new Promise<void>(() => undefined);
    return Promise.reject(new Error("synthetic clock failure"));
  }
}

class CancellationController implements ImapCancellationSignal {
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
    this.#cancelled = true;
    this.#resolve();
  }
}

class TimeoutClock extends TestClock {
  #operationTimeouts = 0;

  override sleep(milliseconds: number): Promise<void> {
    if (milliseconds === 30_000) {
      this.#operationTimeouts += 1;
      return this.#operationTimeouts === 1
        ? new Promise<void>(() => undefined)
        : Promise.resolve();
    }
    return super.sleep(milliseconds);
  }
}

class StableHasher implements Hasher {
  create(): IncrementalHasher {
    let value = "";
    return {
      update(chunk) {
        value += Array.from(chunk).join(",");
      },
      async digest() {
        return hashText(value);
      },
    };
  }

  async digestJson(value: JsonValue): Promise<string> {
    return hashText(canonical(value));
  }
}

class SyntheticSession implements ImapSession {
  securityState: ImapSecurityState = {
    encrypted: true,
    peerVerified: true,
    serverName: "imap.example.invalid",
    protocol: "TLSv1.3",
  };
  capabilityValues: readonly string[] = CAPABILITIES;
  snapshot: ImapFolderSnapshot = {
    uidValidity: "10",
    uidNext: 2,
    highestModSeq: "20",
  };
  initial: ImapInitialPage = {
    uidValidity: "10",
    lastUid: 1,
    complete: true,
    messages: [message(1, "20")],
  };
  incremental: ImapIncrementalPage = {
    uidValidity: "10",
    uidNext: 2,
    lastUid: 1,
    highestModSeq: "20",
    complete: true,
    changes: [],
  };
  readonly initialRequests: ImapInitialPageRequest[] = [];
  readonly incrementalRequests: ImapIncrementalPageRequest[] = [];
  readonly snapshotFolders: string[] = [];
  closed = 0;

  async security(_context: ImapOperationContext): Promise<ImapSecurityState> {
    return this.securityState;
  }

  async capabilities(
    _context: ImapOperationContext,
  ): Promise<readonly string[]> {
    return this.capabilityValues;
  }

  async snapshotFolder(
    folder: string,
    _context: ImapOperationContext,
  ): Promise<ImapFolderSnapshot> {
    this.snapshotFolders.push(folder);
    return this.snapshot;
  }

  async fetchInitialPage(
    request: ImapInitialPageRequest,
  ): Promise<ImapInitialPage> {
    this.initialRequests.push(request);
    return this.initial;
  }

  async fetchIncrementalPage(
    request: ImapIncrementalPageRequest,
  ): Promise<ImapIncrementalPage> {
    this.incrementalRequests.push(request);
    return this.incremental;
  }

  close(): void {
    this.closed += 1;
  }
}

class QueueClient implements ImapClient {
  readonly requests: ImapConnectRequest[] = [];
  readonly #items: Array<ImapSession | SourceConnectorError | Error>;

  constructor(items: readonly (ImapSession | SourceConnectorError | Error)[]) {
    this.#items = [...items];
  }

  async connect(request: ImapConnectRequest): Promise<ImapSession> {
    this.requests.push(request);
    const item = this.#items.shift();
    if (item === undefined) throw new Error("synthetic session missing");
    if (item instanceof Error) throw item;
    return item;
  }
}

function config(
  overrides: Partial<ImapConnectorConfig> = {},
): ImapConnectorConfig {
  return {
    connectorInstanceId: "imap-mail-synthetic",
    host: "imap.example.invalid",
    port: 993,
    account: "mailbox-synthetic",
    folders: ["INBOX"],
    source: "imap-source-synthetic",
    ...overrides,
  };
}

function connector(
  client: ImapClient,
  options: {
    readonly connectorConfig?: ImapConnectorConfig;
    readonly clock?: Clock;
    readonly cancellation?: ImapCancellationSignal;
    readonly credentials?: readonly ImapCredential[];
    readonly refreshes?: boolean[];
    readonly hasher?: Hasher;
    readonly secretProvider?: ImapSecretProvider;
    readonly deleteBatchApproval?: ImapDeleteBatchApproval;
  } = {},
): ImapMailConnector {
  let credentialIndex = 0;
  return new ImapMailConnector({
    config: options.connectorConfig ?? config(),
    client,
    clock: options.clock ?? new TestClock(),
    cancellation: options.cancellation ?? NEVER_CANCELLED,
    hasher: options.hasher ?? new StableHasher(),
    ...(options.deleteBatchApproval === undefined
      ? {}
      : { deleteBatchApproval: options.deleteBatchApproval }),
    secrets: options.secretProvider ?? {
      async getCredential(request) {
        options.refreshes?.push(request.forceRefresh);
        const values = options.credentials ?? [passwordCredential()];
        const value = values[Math.min(credentialIndex, values.length - 1)];
        credentialIndex += 1;
        if (value === undefined) throw new Error("credential missing");
        return value;
      },
    },
  });
}

describe("strict IMAP connector", () => {
  it("bounds best-effort cleanup for cyclic MIME graphs", () => {
    let cancelled = 0;
    const cyclic: Record<string, unknown> = {
      cancelContent() {
        cancelled += 1;
      },
    };
    cyclic["parts"] = [cyclic, cyclic];

    expect(() => cancelMimeTree(cyclic)).not.toThrow();
    expect(cancelled).toBe(1);
  });

  it("replays a whole page identically after the injected clock advances", async () => {
    const first = await collect(
      connector(new QueueClient([new SyntheticSession()]), {
        clock: new TestClock("2030-01-01T00:00:00.000Z"),
      }).poll(null),
    );
    const second = await collect(
      connector(new QueueClient([new SyntheticSession()]), {
        clock: new TestClock("2040-01-01T00:00:00.000Z"),
      }).poll(null),
    );

    expect(second).toEqual(first);
    expect(second[0]?.checkpoint.observedAt).toBe(OBSERVED_AT);
  });

  it("performs an initial bounded scan and checkpoints the original folder baseline", async () => {
    const secret = generatedCanary(11);
    const session = new SyntheticSession();
    session.snapshot = { uidValidity: "77", uidNext: 3, highestModSeq: "90" };
    session.initial = {
      uidValidity: "77",
      lastUid: 2,
      complete: true,
      messages: [message(1, "88"), message(2, "89")],
    };
    const client = new QueueClient([session]);
    const pages = await collect(
      connector(client, {
        credentials: [{ kind: "app-password", value: secret }],
      }).poll(null),
    );

    expect(pages).toHaveLength(1);
    expect(SourcePageSchema.safeParse(pages[0]).success).toBe(true);
    expect(pages[0]?.events).toHaveLength(2);
    expect(folderState(pages[0]!)).toMatchObject({
      phase: "incremental",
      uidValidity: "77",
      uidNext: 3,
      lastUid: 2,
      highestModSeq: "90",
    });
    expect(client.requests[0]?.tls).toEqual({
      mode: "implicit-tls",
      allowStartTls: false,
      rejectUnauthorized: true,
      serverName: "imap.example.invalid",
      minimumVersion: "TLSv1.2",
    });
    expect(session.initialRequests[0]?.fetchPolicy).toEqual({
      peek: true,
      bodyParts: "inline-text-only",
      includeAttachments: false,
      includeHeaders: true,
      includeFlags: true,
      includeModSeq: true,
    });
    expect(JSON.stringify(pages)).not.toContain(secret);
    expect(Object.isFrozen(pages[0])).toBe(true);
    expect(Object.isFrozen(pages[0]?.events)).toBe(true);
    expect(Object.isFrozen(pages[0]?.events[0])).toBe(true);
    expect(Object.isFrozen(pages[0]?.checkpoint.cursor.position)).toBe(true);
  });

  it("resumes an interrupted initial page without recapturing UIDNEXT", async () => {
    const firstSession = new SyntheticSession();
    firstSession.snapshot = {
      uidValidity: "101",
      uidNext: 4,
      highestModSeq: "500",
    };
    firstSession.initial = {
      uidValidity: "101",
      lastUid: 1,
      complete: false,
      messages: [message(1, "490")],
    };
    const polling = connector(new QueueClient([firstSession])).poll(null);
    const iterator = polling[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    await iterator.return?.();
    const firstPage = first.value as SourcePage;
    expect(folderState(firstPage)).toMatchObject({
      phase: "initial",
      baselineUidNext: 4,
      scanLastUid: 1,
    });

    const resumedSession = new SyntheticSession();
    resumedSession.initial = {
      uidValidity: "101",
      lastUid: 3,
      complete: true,
      messages: [message(2, "491"), message(3, "492")],
    };
    const resumed = await collect(
      connector(new QueueClient([resumedSession])).poll(
        firstPage.checkpoint.cursor,
      ),
    );
    expect(resumedSession.snapshotFolders).toEqual([]);
    expect(resumedSession.initialRequests[0]).toMatchObject({
      afterUid: 1,
      beforeUid: 4,
      uidValidity: "101",
    });
    expect(folderState(resumed[0]!)).toMatchObject({
      phase: "incremental",
      uidNext: 4,
      highestModSeq: "500",
    });
  });

  it("emits flag changes as upserts and waits for VANISHED before deleting", async () => {
    const session = new SyntheticSession();
    session.incremental = {
      uidValidity: "10",
      uidNext: 3,
      lastUid: 2,
      highestModSeq: "21",
      complete: true,
      changes: [
        {
          type: "upsert",
          message: message(1, "21", ["\\Seen", "\\Deleted"]),
        },
      ],
    };
    const pages = await collect(
      connector(new QueueClient([session])).poll(incrementalCursor()),
    );
    const event = pages[0]?.events[0];
    expect(event?.type).toBe("upsert");
    if (event?.type !== "upsert") throw new Error("fixture invalid");
    expect(event.document.metadata["deletedFlag"]).toBe(true);
    expect(event.document.metadata["flags"]).toEqual(["\\Deleted", "\\Seen"]);
  });

  it("represents a move as an explicit source delete and destination upsert with collision-safe IDs", async () => {
    const source = new SyntheticSession();
    source.incremental = {
      uidValidity: "10",
      uidNext: 2,
      lastUid: 1,
      highestModSeq: "21",
      complete: true,
      changes: [{ type: "vanished", uid: 1, earlier: false }],
    };
    const destination = new SyntheticSession();
    destination.incremental = {
      uidValidity: "20",
      uidNext: 2,
      lastUid: 1,
      highestModSeq: "31",
      complete: true,
      changes: [{ type: "upsert", message: message(1, "31") }],
    };
    const pages = await collect(
      connector(new QueueClient([source, destination]), {
        connectorConfig: config({ folders: ["INBOX", "Archive"] }),
      }).poll(twoFolderCursor()),
    );
    expect(pages).toHaveLength(2);
    expect(pages[0]?.events[0]?.type).toBe("delete");
    expect(pages[1]?.events[0]?.type).toBe("upsert");
    const left = eventId(pages[0]!.events[0]!);
    const right = eventId(pages[1]!.events[0]!);
    expect(left).not.toBe(right);
    expect(left).not.toContain("INBOX");
    expect(right).not.toContain("Archive");
  });

  it("blocks an oversized VANISHED batch before yield unless its exact page is approved", async () => {
    const tombstoneSession = (): SyntheticSession => {
      const session = new SyntheticSession();
      session.incremental = {
        uidValidity: "10",
        uidNext: 4,
        lastUid: 3,
        highestModSeq: "22",
        complete: true,
        changes: [
          { type: "vanished", uid: 1, earlier: false },
          { type: "vanished", uid: 2, earlier: true },
        ],
      };
      return session;
    };
    const blockedPages = connector(new QueueClient([tombstoneSession()]), {
      connectorConfig: config({ deleteCircuitBreakerThreshold: 1 }),
      deleteBatchApproval: {
        approveDeleteBatch: () => ({
          approved: true,
          pageId: "imap-page:stale-approval",
        }),
      },
    }).poll(incrementalCursor());
    const blocked = blockedPages[Symbol.asyncIterator]();

    await expect(blocked.next()).rejects.toMatchObject({
      code: "response-too-large",
      detail: "delete-circuit-breaker",
      retryable: false,
    });

    let proposal: ImapDeleteBatchProposal | undefined;
    const approval: ImapDeleteBatchApproval = {
      approveDeleteBatch(candidate) {
        proposal = candidate;
        return { approved: true, pageId: candidate.pageId };
      },
    };
    const approved = await collect(
      connector(new QueueClient([tombstoneSession()]), {
        connectorConfig: config({ deleteCircuitBreakerThreshold: 1 }),
        deleteBatchApproval: approval,
      }).poll(incrementalCursor()),
    );

    expect(approved[0]?.events).toHaveLength(2);
    expect(approved[0]?.events.every((event) => event.type === "delete")).toBe(
      true,
    );
    expect(proposal).toMatchObject({
      formatVersion: 1,
      connectorInstanceId: "imap-mail-synthetic",
      previousSequence: 4,
      nextSequence: 5,
      deleteCount: 2,
      eventCount: 2,
    });
    expect(proposal?.pageId).toBe(approved[0]?.checkpoint.pageId);
    expect(JSON.stringify(proposal)).not.toContain("INBOX");
  });

  it("returns cursor-expired on UIDVALIDITY change without resetting or emitting deletes", async () => {
    const session = new SyntheticSession();
    session.incremental = {
      ...session.incremental,
      uidValidity: "999",
    };
    let failure: unknown;
    try {
      await collect(
        connector(new QueueClient([session])).poll(incrementalCursor()),
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(SourceConnectorError);
    expect(failure).toMatchObject({ code: "cursor-expired", retryable: false });
    expect(session.snapshotFolders).toEqual([]);
  });

  it("never infers mass deletion from an empty incremental result", async () => {
    const session = new SyntheticSession();
    const pages = await collect(
      connector(new QueueClient([session])).poll(incrementalCursor()),
    );
    expect(pages[0]?.events).toEqual([]);
    expect(folderState(pages[0]!)).toMatchObject({ phase: "incremental" });
  });

  it.each([
    [
      { encrypted: false, peerVerified: false, serverName: "", protocol: "" },
      CAPABILITIES,
    ],
    [
      {
        encrypted: true,
        peerVerified: true,
        serverName: "imap.example.invalid",
        protocol: "TLSv1.3",
      },
      ["IMAP4rev1", "UIDPLUS"],
    ],
  ] as const)(
    "refuses insecure TLS or insufficient deterministic-sync capability",
    async (security, capabilities) => {
      const session = new SyntheticSession();
      session.securityState = security;
      session.capabilityValues = capabilities;
      await expect(
        collect(connector(new QueueClient([session])).poll(null)),
      ).rejects.toMatchObject({ code: "permission-denied" });
      expect(session.initialRequests).toEqual([]);
    },
  );

  it("refreshes OAuth exactly once on authentication failure", async () => {
    const refreshes: boolean[] = [];
    const firstToken = generatedCanary(41);
    const secondToken = generatedCanary(42);
    const session = new SyntheticSession();
    const client = new QueueClient([
      new SourceConnectorError("authentication-failed", false),
      session,
    ]);
    const pages = await collect(
      connector(client, {
        credentials: [
          { kind: "oauth2", value: firstToken },
          { kind: "oauth2", value: secondToken },
        ],
        refreshes,
      }).poll(null),
    );
    expect(pages).toHaveLength(1);
    expect(refreshes).toEqual([false, true]);
    expect(JSON.stringify(pages)).not.toContain(firstToken);
    expect(JSON.stringify(pages)).not.toContain(secondToken);
  });

  it.each([
    ["authentication-failed", false],
    ["permission-denied", false],
  ] as const)("preserves fixed client %s errors", async (code, retryable) => {
    await expect(
      collect(
        connector(
          new QueueClient([new SourceConnectorError(code, retryable)]),
        ).poll(null),
      ),
    ).rejects.toMatchObject({ code, retryable });
  });

  it("reconnects once for provider failure and honors bounded throttle delay", async () => {
    const clock = new TestClock();
    const session = new SyntheticSession();
    const client = new QueueClient([
      new SourceConnectorError("provider-unavailable", true),
      new SourceConnectorError("throttled", true, 2_000),
      session,
    ]);
    const pages = await collect(connector(client, { clock }).poll(null));
    expect(pages).toHaveLength(1);
    expect(client.requests).toHaveLength(3);
    expect(clock.backoffs).toEqual([2_000]);
  });

  it("prefers plain MIME and sanitizes HTML-only fallback", async () => {
    const session = new SyntheticSession();
    session.snapshot = { uidValidity: "10", uidNext: 3, highestModSeq: "20" };
    session.initial = {
      uidValidity: "10",
      lastUid: 2,
      complete: true,
      messages: [
        message(1, "19", [], {
          mimeType: "multipart/alternative",
          parts: [
            textPart("Plain winner").part,
            {
              mimeType: "text/html",
              charset: "utf-8",
              content: byteStream(0, "<p>HTML loser</p>"),
            },
          ],
        }),
        message(2, "20", [], {
          mimeType: "text/html",
          charset: "utf-8",
          content: byteStream(
            0,
            "<p>Hello &amp; safe</p><script>credential-canary</script>",
          ),
        }),
      ],
    };
    const pages = await collect(
      connector(new QueueClient([session])).poll(null),
    );
    const events = pages[0]!.events;
    if (events[0]?.type !== "upsert" || events[1]?.type !== "upsert") {
      throw new Error("fixture invalid");
    }
    expect(events[0].document.body).toBe("Plain winner");
    expect(events[1].document.body).toContain("Hello & safe");
    expect(events[1].document.body).not.toContain("credential-canary");
  });

  it("bounds streamed MIME and rejects an adapter that supplies attachment bytes", async () => {
    let oversizedCancelled = 0;
    const oversized = new SyntheticSession();
    oversized.initial = {
      ...oversized.initial,
      messages: [
        message(1, "20", [], {
          mimeType: "text/plain",
          content: byteStream(4_000_001),
          cancelContent() {
            oversizedCancelled += 1;
          },
        }),
      ],
    };
    await expect(
      collect(connector(new QueueClient([oversized])).poll(null)),
    ).rejects.toMatchObject({ code: "response-too-large" });
    expect(oversizedCancelled).toBeGreaterThan(0);

    let attachmentCancelled = 0;
    const attachment = new SyntheticSession();
    attachment.initial = {
      ...attachment.initial,
      messages: [
        message(1, "20", [], {
          mimeType: "application/octet-stream",
          disposition: "attachment",
          filename: "payload.bin",
          content: byteStream(10),
          cancelContent() {
            attachmentCancelled += 1;
          },
        }),
      ],
    };
    await expect(
      collect(connector(new QueueClient([attachment])).poll(null)),
    ).rejects.toMatchObject({ code: "response-invalid" });
    expect(attachmentCancelled).toBeGreaterThan(0);

    const malformed = new SyntheticSession();
    malformed.initial = {
      ...malformed.initial,
      messages: [message(1, "20", [], { mimeType: "not-a-mime-type" })],
    };
    await expect(
      collect(connector(new QueueClient([malformed])).poll(null)),
    ).rejects.toMatchObject({ code: "response-invalid" });
  });

  it("deduplicates replayed changes from the bounded cursor window and cancels skipped body streams", async () => {
    const firstPart = textPart("first");
    const firstSession = new SyntheticSession();
    firstSession.incremental = {
      uidValidity: "10",
      uidNext: 3,
      lastUid: 2,
      highestModSeq: "21",
      complete: true,
      changes: [
        { type: "upsert", message: message(2, "21", [], firstPart.part) },
      ],
    };
    const first = await collect(
      connector(new QueueClient([firstSession])).poll(incrementalCursor()),
    );
    expect(first[0]?.events).toHaveLength(1);

    const replayPart = textPart("replay");
    const replay = new SyntheticSession();
    replay.incremental = firstSession.incremental;
    replay.incremental = {
      ...replay.incremental,
      changes: [
        { type: "upsert", message: message(2, "21", [], replayPart.part) },
      ],
    };
    const second = await collect(
      connector(new QueueClient([replay])).poll(first[0]!.checkpoint.cursor),
    );
    expect(second[0]?.events).toEqual([]);
    expect(replayPart.cancelled()).toBeGreaterThan(0);
  });

  it("sanitizes raw adapter errors, times out, and stops before connect when cancelled", async () => {
    const canary = generatedCanary(81);
    const throwing: ImapClient = {
      async connect() {
        throw new Error(canary);
      },
    };
    let failure: unknown;
    try {
      await collect(connector(throwing).poll(null));
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "provider-unavailable" });
    expect(JSON.stringify(failure)).not.toContain(canary);

    let timeoutCalls = 0;
    const hanging: ImapClient = {
      connect() {
        timeoutCalls += 1;
        return new Promise(() => undefined);
      },
    };
    await expect(
      collect(connector(hanging, { clock: new TimeoutClock() }).poll(null)),
    ).rejects.toMatchObject({ code: "provider-unavailable" });
    expect(timeoutCalls).toBe(2);

    let cancelledCalls = 0;
    const cancelledClient: ImapClient = {
      async connect() {
        cancelledCalls += 1;
        return new SyntheticSession();
      },
    };
    await expect(
      collect(
        connector(cancelledClient, {
          cancellation: { cancelled: true, wait: async () => undefined },
        }).poll(null),
      ),
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(cancelledCalls).toBe(0);
  });

  it("treats secret-provider outages as retryable rather than reauthorization", async () => {
    const canary = generatedCanary(82);
    const imap = connector(new QueueClient([]), {
      secretProvider: {
        async getCredential() {
          throw new Error(canary);
        },
      },
    });

    let failure: unknown;
    try {
      await collect(imap.poll(null));
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: "provider-unavailable",
      retryable: true,
    });
    expect(JSON.stringify(failure)).not.toContain(canary);
  });

  it("maps in-flight operation cancellation to the public nonretryable code", async () => {
    const cancellation = new CancellationController();
    let calls = 0;
    const hanging: ImapClient = {
      connect() {
        calls += 1;
        return new Promise<ImapSession>(() => undefined);
      },
    };
    const pending = collect(connector(hanging, { cancellation }).poll(null));
    await waitFor(() => calls === 1);

    cancellation.cancel();

    await expect(pending).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(calls).toBe(1);
  });

  it("closes a connect session that resolves after cancellation", async () => {
    const cancellation = new CancellationController();
    const session = new SyntheticSession();
    let calls = 0;
    let resolveConnect!: (session: ImapSession) => void;
    const delayed: ImapClient = {
      connect() {
        calls += 1;
        return new Promise<ImapSession>((resolve) => {
          resolveConnect = resolve;
        });
      },
    };
    const pending = collect(connector(delayed, { cancellation }).poll(null));
    await waitFor(() => calls === 1);

    cancellation.cancel();

    await expect(pending).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(session.closed).toBe(0);

    resolveConnect(session);
    await waitFor(() => session.closed === 1);
    expect(session.closed).toBe(1);
  });

  it("cancels and returns a hanging MIME body iterator", async () => {
    const cancellation = new CancellationController();
    const session = new SyntheticSession();
    let nextCalls = 0;
    let returnCalls = 0;
    let cancelCalls = 0;
    const content: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            nextCalls += 1;
            return new Promise<IteratorResult<Uint8Array>>(() => undefined);
          },
          async return() {
            returnCalls += 1;
            return { done: true, value: undefined };
          },
        };
      },
    };
    session.initial = {
      ...session.initial,
      messages: [
        message(1, "20", [], {
          mimeType: "text/plain",
          charset: "utf-8",
          content,
          cancelContent() {
            cancelCalls += 1;
          },
        }),
      ],
    };
    const pending = collect(
      connector(new QueueClient([session]), { cancellation }).poll(null),
    );
    await waitFor(() => nextCalls === 1);

    cancellation.cancel();

    await expect(pending).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    await waitFor(() => returnCalls === 1 && cancelCalls > 0);
    expect(returnCalls).toBe(1);
    expect(cancelCalls).toBeGreaterThan(0);
    expect(session.closed).toBe(1);
  });

  it("bounds credential lookup with the active cancellation context", async () => {
    const cancellation = new CancellationController();
    let credentialRequest:
      Parameters<ImapSecretProvider["getCredential"]>[0] | undefined;
    const client = new QueueClient([]);
    const pending = collect(
      connector(client, {
        cancellation,
        secretProvider: {
          getCredential(request) {
            credentialRequest = request;
            return new Promise<ImapCredential>(() => undefined);
          },
        },
      }).poll(null),
    );
    await waitFor(() => credentialRequest !== undefined);

    cancellation.cancel();

    await expect(pending).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(credentialRequest).toMatchObject({
      timeoutMs: 30_000,
      cancellation,
    });
    expect(client.requests).toEqual([]);
  });

  it("lets cancellation win an adapter rejection delivered in the same turn", async () => {
    const cancellation = new CancellationController();
    let calls = 0;
    let rejectConnect!: (error: Error) => void;
    const racing: ImapClient = {
      connect() {
        calls += 1;
        return new Promise<ImapSession>((_resolve, reject) => {
          rejectConnect = reject;
        });
      },
    };
    const pending = collect(connector(racing, { cancellation }).poll(null));
    await waitFor(() => calls === 1);

    rejectConnect(new Error("synthetic adapter failure"));
    cancellation.cancel();

    await expect(pending).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
  });

  it("maps cancellation during throttle backoff without reconnecting", async () => {
    const cancellation = new CancellationController();
    const client = new QueueClient([
      new SourceConnectorError("throttled", true, 2_000),
      new SyntheticSession(),
    ]);
    const pending = collect(
      connector(client, {
        cancellation,
        clock: new BlockingBackoffClock(),
      }).poll(null),
    );
    await waitFor(() => client.requests.length === 1);

    cancellation.cancel();

    await expect(pending).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(client.requests).toHaveLength(1);
  });

  it("keeps a non-cancellation throttle sleep failure provider-unavailable", async () => {
    const client = new QueueClient([
      new SourceConnectorError("throttled", true, 2_000),
      new SyntheticSession(),
    ]);

    await expect(
      collect(
        connector(client, { clock: new RejectingBackoffClock() }).poll(null),
      ),
    ).rejects.toMatchObject({
      code: "provider-unavailable",
      retryable: false,
    });
    expect(client.requests).toHaveLength(1);
  });

  it("sanitizes hasher failures that contain cursor and folder material", async () => {
    const canary = generatedCanary(85);
    const session = new SyntheticSession();
    session.snapshot = { uidValidity: "10", uidNext: 1, highestModSeq: "20" };
    session.initial = {
      uidValidity: "10",
      lastUid: 0,
      complete: true,
      messages: [],
    };
    const hasher: Hasher = {
      create() {
        throw new Error(canary);
      },
      async digestJson(value) {
        throw new Error(`${canary}:${JSON.stringify(value)}`);
      },
    };
    let failure: unknown;
    try {
      await collect(
        connector(new QueueClient([session]), { hasher }).poll(null),
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "provider-unavailable" });
    expect(JSON.stringify(failure)).not.toContain(canary);
    expect(JSON.stringify(failure)).not.toContain("INBOX");
  });

  it("rejects hostile config, embedded secrets, and cross-folder cursor mutation", async () => {
    const canary = generatedCanary(91);
    expect(() =>
      connector(new QueueClient([]), {
        connectorConfig: config({ host: "https://hostile.invalid" }),
      }),
    ).toThrowError(expect.objectContaining({ code: "configuration-invalid" }));
    expect(() =>
      connector(new QueueClient([]), {
        connectorConfig: config({ folders: ["INBOX\r\nLOGIN"] }),
      }),
    ).toThrowError(expect.objectContaining({ code: "configuration-invalid" }));
    let secretFailure: unknown;
    try {
      connector(new QueueClient([]), {
        connectorConfig: {
          ...config(),
          password: canary,
        } as unknown as ImapConnectorConfig,
      });
    } catch (error) {
      secretFailure = error;
    }
    expect(secretFailure).toMatchObject({ code: "configuration-invalid" });
    expect(JSON.stringify(secretFailure)).not.toContain(canary);

    const cursor = incrementalCursor();
    const position = cursor.position as Record<string, JsonValue>;
    position["folders"] = [
      {
        ...((position["folders"] as JsonValue[])[0] as Record<
          string,
          JsonValue
        >),
        folder: "Other",
      },
    ];
    const client = new QueueClient([]);
    await expect(collect(connector(client).poll(cursor))).rejects.toMatchObject(
      {
        code: "cursor-invalid",
      },
    );
    expect(client.requests).toEqual([]);
  });

  it("deep-freezes manifest and returns credential-free authentication state", async () => {
    const imap = connector(new QueueClient([]));
    expect(Object.isFrozen(imap.manifest)).toBe(true);
    expect(Object.isFrozen(imap.manifest.capabilities)).toBe(true);
    expect(imap.connectorType).toBe("memory-cortex.imap");
    expect(imap.instanceId).toBe("imap-mail-synthetic");
    expect(imap.manifest).toMatchObject({
      manifestVersion: 1,
      connectorType: "memory-cortex.imap",
      sdkCompatibility: { minimum: "1.0.0", maximumExclusive: "2.0.0" },
      configuration: {
        schemaVersion: 1,
        jsonSchema: { type: "object", additionalProperties: false },
      },
    });
    expect(
      imap.manifest.configuration.jsonSchema["properties"],
    ).not.toHaveProperty("connectorInstanceId");
    const state = await imap.authenticate({
      cancellation: NEVER_CANCELLED,
    });
    expect(Object.isFrozen(state)).toBe(true);
    expect(Object.isFrozen(state.secretRefs)).toBe(true);
    expect(JSON.stringify(state)).not.toContain("password");
  });

  it("keeps the public schema rejection corpus aligned with the runtime parser", () => {
    const valid = config();
    const corpus: Array<{
      readonly accepted: boolean;
      readonly config: unknown;
      readonly name: string;
    }> = [
      { name: "valid", accepted: true, config: valid },
      {
        name: "uppercase host",
        accepted: false,
        config: { ...valid, host: "IMAP.example.invalid" },
      },
      {
        name: "local host",
        accepted: false,
        config: { ...valid, host: "imap.example.local" },
      },
      {
        name: "unsafe account",
        accepted: false,
        config: { ...valid, account: "unsafe account" },
      },
      {
        name: "folder length",
        accepted: false,
        config: { ...valid, folders: ["x".repeat(513)] },
      },
      {
        name: "trimmed folder",
        accepted: false,
        config: { ...valid, folders: [" INBOX"] },
      },
      {
        name: "control in folder",
        accepted: false,
        config: { ...valid, folders: ["IN\u0000BOX"] },
      },
      {
        name: "case-insensitive duplicate folder",
        accepted: false,
        config: { ...valid, folders: ["INBOX", "inbox"] },
      },
      {
        name: "unsafe source",
        accepted: false,
        config: { ...valid, source: "unsafe source" },
      },
      {
        name: "port maximum",
        accepted: false,
        config: { ...valid, port: 65_536 },
      },
    ];
    const schema = IMAP_CONNECTOR_MANIFEST.configuration.jsonSchema;

    for (const entry of corpus) {
      const publicConfig = { ...(entry.config as Record<string, unknown>) };
      delete publicConfig["connectorInstanceId"];
      expect(schemaAccepts(publicConfig, schema), entry.name).toBe(
        entry.accepted,
      );
      expect(
        runtimeAcceptsImapConfig(entry.config),
        `${entry.name} runtime`,
      ).toBe(entry.accepted);
    }
  });

  it("uses the public operation context as the active cancellation boundary", async () => {
    const client = new QueueClient([]);
    const imap = connector(client);
    const cancellation = {
      cancelled: true,
      wait: async () => undefined,
    } as const;

    await expect(imap.authenticate({ cancellation })).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    await expect(
      collect(imap.poll(null, { cancellation })),
    ).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
    expect(client.requests).toEqual([]);
  });
});

function runtimeAcceptsImapConfig(value: unknown): boolean {
  try {
    connector(new QueueClient([]), {
      connectorConfig: value as ImapConnectorConfig,
    });
    return true;
  } catch {
    return false;
  }
}

function schemaAccepts(value: unknown, schema: unknown): boolean {
  if (!isPlainRecord(schema)) return true;
  if ("const" in schema && !Object.is(value, schema["const"])) return false;
  const type = schema["type"];
  if (type === "object") {
    if (!isPlainRecord(value)) return false;
    const properties = isPlainRecord(schema["properties"])
      ? schema["properties"]
      : {};
    const required = Array.isArray(schema["required"])
      ? schema["required"]
      : [];
    if (
      required.some(
        (key) => typeof key !== "string" || !Object.hasOwn(value, key),
      )
    ) {
      return false;
    }
    if (
      schema["additionalProperties"] === false &&
      Object.keys(value).some((key) => !Object.hasOwn(properties, key))
    ) {
      return false;
    }
    return Object.entries(value).every(([key, child]) =>
      Object.hasOwn(properties, key)
        ? schemaAccepts(child, properties[key])
        : true,
    );
  }
  if (type === "array") {
    if (!Array.isArray(value)) return false;
    if (
      !withinSchemaBound(value.length, schema["minItems"], schema["maxItems"])
    ) {
      return false;
    }
    if (
      schema["uniqueItems"] === true &&
      new Set(value.map((item) => JSON.stringify(item))).size !== value.length
    ) {
      return false;
    }
    if (
      schema["x-memory-cortex-caseInsensitiveUniqueItems"] === true &&
      value.every((item) => typeof item === "string") &&
      new Set(value.map((item) => item.toLowerCase())).size !== value.length
    ) {
      return false;
    }
    return value.every((item) => schemaAccepts(item, schema["items"]));
  }
  if (type === "string") {
    if (typeof value !== "string") return false;
    if (
      !withinSchemaBound(value.length, schema["minLength"], schema["maxLength"])
    ) {
      return false;
    }
    return (
      typeof schema["pattern"] !== "string" ||
      new RegExp(schema["pattern"], "u").test(value)
    );
  }
  if (type === "integer") {
    return (
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      withinSchemaBound(value, schema["minimum"], schema["maximum"])
    );
  }
  return true;
}

function withinSchemaBound(
  value: number,
  minimum: unknown,
  maximum: unknown,
): boolean {
  return (
    (typeof minimum !== "number" || value >= minimum) &&
    (typeof maximum !== "number" || value <= maximum)
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function message(
  uid: number,
  modSeq: string,
  flags: readonly string[] = [],
  mime: ImapMimePart = textPart(`Body ${uid}`).part,
): ImapMessage {
  return {
    uid,
    modSeq,
    flags,
    internalDate: OBSERVED_AT,
    headers: [
      { name: "From", value: "Sender Synthetic" },
      { name: "To", value: "Recipient Synthetic" },
      { name: "Subject", value: `Subject ${uid}` },
      { name: "Date", value: OBSERVED_AT },
    ],
    mime,
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error("condition was not reached");
}

function textPart(value: string): {
  readonly part: ImapMimePart;
  readonly cancelled: () => number;
} {
  let cancellations = 0;
  return {
    part: {
      mimeType: "text/plain",
      charset: "utf-8",
      content: byteStream(new TextEncoder().encode(value).byteLength, value),
      cancelContent() {
        cancellations += 1;
      },
    },
    cancelled: () => cancellations,
  };
}

function byteStream(length: number, text?: string): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      if (text !== undefined) {
        yield new TextEncoder().encode(text);
        return;
      }
      const chunk = new Uint8Array(Math.min(length, 1_000_000));
      let remaining = length;
      while (remaining > 0) {
        const size = Math.min(remaining, chunk.byteLength);
        yield chunk.slice(0, size);
        remaining -= size;
      }
    },
  };
}

function passwordCredential(): ImapCredential {
  return { kind: "password", value: generatedCanary(3) };
}

function incrementalCursor(): ConnectorCursor {
  return {
    connectorId: "imap-mail-synthetic",
    sequence: 4,
    position: {
      formatVersion: 1,
      kind: "imap-qresync-mail",
      host: "imap.example.invalid",
      port: 993,
      account: "mailbox-synthetic",
      nextFolderIndex: 0,
      folders: [
        {
          folder: "INBOX",
          phase: "incremental",
          uidValidity: "10",
          uidNext: 2,
          lastUid: 1,
          highestModSeq: "20",
          recentChangeIds: [],
        },
      ],
    },
  };
}

function twoFolderCursor(): ConnectorCursor {
  return {
    connectorId: "imap-mail-synthetic",
    sequence: 9,
    position: {
      formatVersion: 1,
      kind: "imap-qresync-mail",
      host: "imap.example.invalid",
      port: 993,
      account: "mailbox-synthetic",
      nextFolderIndex: 0,
      folders: [
        {
          folder: "INBOX",
          phase: "incremental",
          uidValidity: "10",
          uidNext: 2,
          lastUid: 1,
          highestModSeq: "20",
          recentChangeIds: [],
        },
        {
          folder: "Archive",
          phase: "incremental",
          uidValidity: "20",
          uidNext: 1,
          lastUid: 0,
          highestModSeq: "30",
          recentChangeIds: [],
        },
      ],
    },
  };
}

async function collect(
  iterable: AsyncIterable<SourcePage>,
): Promise<SourcePage[]> {
  const output: SourcePage[] = [];
  for await (const page of iterable) output.push(page);
  return output;
}

function folderState(page: SourcePage): Readonly<Record<string, JsonValue>> {
  const position = page.checkpoint.cursor.position;
  if (
    position === null ||
    typeof position !== "object" ||
    Array.isArray(position)
  ) {
    throw new Error("fixture cursor invalid");
  }
  const folders = (position as Record<string, JsonValue>)["folders"];
  if (
    !Array.isArray(folders) ||
    typeof folders[0] !== "object" ||
    folders[0] === null
  ) {
    throw new Error("fixture folder invalid");
  }
  return folders[0] as Readonly<Record<string, JsonValue>>;
}

function eventId(event: SourcePage["events"][number]): string {
  return event.type === "upsert"
    ? event.document.external_id
    : event.external_id;
}

function generatedCanary(seed: number, length = 48): string {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
  let state = seed >>> 0;
  let output = "";
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    output += alphabet[state % alphabet.length];
  }
  return output;
}

function canonical(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Readonly<Record<string, JsonValue>>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key] ?? null)}`)
    .join(",")}}`;
}

function hashText(value: string): string {
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return `sha256:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}
