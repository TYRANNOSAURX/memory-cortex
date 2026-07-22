import { Readable } from "node:stream";

import { describe, expect, it } from "vitest";

import type {
  DownloadObject,
  ExpungeEvent,
  FetchMessageObject,
  FetchOptions,
  FetchQueryObject,
  ImapFlowOptions,
  MailboxLockObject,
  MailboxObject,
  MessageStructureObject,
  SearchObject,
  SequenceString,
} from "imapflow";

import {
  ImapFlowClient,
  type ImapCancellationSignal,
  type ImapConnectRequest,
  type ImapFetchPolicy,
  type ImapFlowFactory,
  type ImapFlowWireClient,
  type ImapIncrementalPageRequest,
  type ImapInitialPageRequest,
  type ImapMimePart,
  type ImapOperationContext,
} from "../src/index.js";

const NEVER_CANCELLED: ImapCancellationSignal = {
  cancelled: false,
  wait: () => new Promise<void>(() => undefined),
};

const FETCH_POLICY: ImapFetchPolicy = {
  peek: true,
  bodyParts: "inline-text-only",
  includeAttachments: false,
  includeHeaders: true,
  includeFlags: true,
  includeModSeq: true,
};

interface FetchCall {
  readonly range: SequenceString | number[] | SearchObject;
  readonly query: FetchQueryObject;
  readonly options?: FetchOptions;
}

class FakeWire implements ImapFlowWireClient {
  secureConnection = true;
  capabilities = new Map<string, boolean | number>([
    ["IMAP4rev1", true],
    ["UIDPLUS", true],
    ["CONDSTORE", true],
    ["QRESYNC", true],
  ]);
  enabled = new Set(["CONDSTORE", "QRESYNC"]);
  usable = true;
  mailbox: MailboxObject | false = mailbox();
  socket = {
    encrypted: true,
    authorized: true,
    servername: "imap.example.test",
    destroyed: false,
    getProtocol: () => "TLSv1.3",
  };
  connectFailure?: unknown;
  connectHangs = false;
  lockHangs = false;
  qresyncMailbox: (MailboxObject & { readonly qresync?: boolean }) | undefined;
  qresyncEvents: ExpungeEvent[] = [];
  expungeHandler: ((event: ExpungeEvent) => Promise<void> | void) | undefined;
  fetchBatches: FetchMessageObject[][] = [];
  readonly fetchCalls: FetchCall[] = [];
  readonly lockCalls: Array<{
    readonly path: string | string[];
    readonly options: unknown;
  }> = [];
  readonly mailboxOpenCalls: Array<{
    readonly path: string | string[];
    readonly options: unknown;
  }> = [];
  readonly downloadCalls: Array<{
    readonly uid: SequenceString;
    readonly part?: string;
    readonly options?: {
      readonly uid?: boolean;
      readonly maxBytes?: number;
      readonly chunkSize?: number;
    };
  }> = [];
  readonly downloads = new Map<
    string,
    { readonly contentType: string; readonly chunks: readonly Uint8Array[] }
  >();
  closeCalls = 0;
  releaseCalls = 0;

  async connect(): Promise<void> {
    if (this.connectHangs) return new Promise(() => undefined);
    if (this.connectFailure !== undefined) throw this.connectFailure;
  }

  async logout(): Promise<void> {}

  close(): void {
    this.closeCalls += 1;
  }

  async mailboxOpen(
    path: string | string[],
    options?: {
      readonly readOnly: true;
      readonly description?: string;
      readonly uidValidity: bigint;
      readonly changedSince: bigint;
    },
  ): Promise<MailboxObject & { readonly qresync?: boolean }> {
    this.mailboxOpenCalls.push({ path, options });
    for (const event of this.qresyncEvents) await this.expungeHandler?.(event);
    const selected = this.qresyncMailbox ?? {
      ...mailbox(),
      qresync: true,
    };
    this.mailbox = selected;
    return selected;
  }

  async getMailboxLock(
    path: string | string[],
    options?: {
      readonly readOnly?: boolean;
      readonly description?: string;
      readonly acquireTimeout?: number;
      readonly maxLockHoldTime?: number | false;
    },
  ): Promise<MailboxLockObject> {
    this.lockCalls.push({ path, options });
    if (this.lockHangs) return new Promise(() => undefined);
    if (this.mailbox !== false) {
      this.mailbox = { ...this.mailbox, path: String(path), readOnly: true };
    }
    return {
      path: String(path),
      release: () => {
        this.releaseCalls += 1;
      },
    };
  }

  async *fetch(
    range: SequenceString | number[] | SearchObject,
    query: FetchQueryObject,
    options?: FetchOptions,
  ): AsyncIterableIterator<FetchMessageObject> {
    this.fetchCalls.push({
      range,
      query,
      ...(options === undefined ? {} : { options }),
    });
    for (const item of this.fetchBatches.shift() ?? []) yield item;
  }

  async download(
    range: SequenceString,
    part?: string,
    options?: {
      readonly uid?: boolean;
      readonly maxBytes?: number;
      readonly chunkSize?: number;
    },
  ): Promise<DownloadObject> {
    this.downloadCalls.push({
      uid: range,
      ...(part === undefined ? {} : { part }),
      ...(options === undefined ? {} : { options }),
    });
    const value = this.downloads.get(String(part)) ?? {
      contentType: "text/plain",
      chunks: [new TextEncoder().encode(`body-${String(part)}`)],
    };
    return {
      meta: {
        expectedSize: value.chunks.reduce(
          (total, chunk) => total + chunk.byteLength,
          0,
        ),
        contentType: value.contentType,
        disposition: "inline",
        charset: "utf-8",
      },
      content: Readable.from(value.chunks),
    };
  }
}

class QueueFactory implements ImapFlowFactory {
  readonly options: ImapFlowOptions[] = [];
  readonly #wires: FakeWire[];

  constructor(wires: readonly FakeWire[]) {
    this.#wires = [...wires];
  }

  create(options: ImapFlowOptions): ImapFlowWireClient {
    this.options.push(options);
    const wire = this.#wires.shift();
    if (wire === undefined) throw new Error("synthetic factory exhausted");
    wire.expungeHandler = options.expungeHandler;
    return wire;
  }
}

describe("ImapFlow production wire adapter", () => {
  it("pins implicit verified TLS, exact SNI, disabled logs, strict timeouts, and password SASL", async () => {
    const secret = canary(1);
    const wire = new FakeWire();
    const factory = new QueueFactory([wire]);
    const session = await new ImapFlowClient(factory).connect(
      connectRequest({ kind: "app-password", value: secret }),
    );
    const options = factory.options[0];

    expect(options).toMatchObject({
      host: "imap.example.test",
      port: 993,
      secure: true,
      doSTARTTLS: false,
      servername: "imap.example.test",
      logger: false,
      logRaw: false,
      emitLogs: false,
      qresync: true,
      disableAutoIdle: true,
      connectionTimeout: 30_000,
      greetingTimeout: 30_000,
      socketTimeout: 30_000,
      auth: { user: "mailbox" + "@" + "example.test", pass: secret },
      tls: {
        minVersion: "TLSv1.2",
        rejectUnauthorized: true,
        servername: "imap.example.test",
      },
    });
    expect(options?.auth).not.toHaveProperty("accessToken");
    await expect(session.security(context())).resolves.toEqual({
      encrypted: true,
      peerVerified: true,
      serverName: "imap.example.test",
      protocol: "TLSv1.3",
    });
    await expect(session.capabilities(context())).resolves.toEqual([
      "CONDSTORE",
      "IMAP4REV1",
      "QRESYNC",
      "UIDPLUS",
    ]);
  });

  it("uses OAuth accessToken without a password and emits only fixed auth errors", async () => {
    const secret = canary(2);
    const failing = new FakeWire();
    failing.connectFailure = Object.assign(
      new Error(`wire LOGIN rejected ${secret}`),
      {
        authenticationFailed: true,
        responseText: `provider detail ${secret}`,
      },
    );
    const oauth = new FakeWire();
    const factory = new QueueFactory([failing, oauth]);
    const client = new ImapFlowClient(factory);

    let failure: unknown;
    try {
      await client.connect(connectRequest({ kind: "oauth2", value: secret }));
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: "authentication-failed",
      message: "IMAP authentication failed",
      retryable: false,
    });
    expect(JSON.stringify(failure)).not.toContain(secret);
    expect(failing.closeCalls).toBeGreaterThan(0);

    const session = await client.connect(
      connectRequest({ kind: "oauth2", value: secret }),
    );
    expect(factory.options[1]?.auth).toEqual({
      user: "mailbox" + "@" + "example.test",
      accessToken: secret,
    });
    expect(factory.options[1]?.auth).not.toHaveProperty("pass");
    session.close();
  });

  it("requires deterministic extensions to be advertised and enabled", async () => {
    const wire = new FakeWire();
    wire.enabled.delete("QRESYNC");
    const session = await connect(wire);
    await expect(session.capabilities(context())).rejects.toMatchObject({
      code: "permission-denied",
    });
  });

  it("takes read-only locks and snapshots UIDVALIDITY, UIDNEXT, and HIGHESTMODSEQ", async () => {
    const wire = new FakeWire();
    wire.mailbox = mailbox({
      uidValidity: 77n,
      uidNext: 901,
      highestModseq: 444n,
    });
    const session = await connect(wire);
    await expect(session.snapshotFolder("INBOX", context())).resolves.toEqual({
      uidValidity: "77",
      uidNext: 901,
      highestModSeq: "444",
    });
    expect(wire.lockCalls[0]).toMatchObject({
      path: "INBOX",
      options: {
        readOnly: true,
        acquireTimeout: 30_000,
        maxLockHoldTime: 30_000,
      },
    });
    expect(wire.releaseCalls).toBe(1);
  });

  it("advances sparse bounded UID windows and makes dense partial checkpoints monotonic", async () => {
    const sparse = new FakeWire();
    sparse.mailbox = mailbox({ uidNext: 20_000 });
    sparse.fetchBatches.push([messageRow(2, 80n), messageRow(9_000, 81n)]);
    sparse.fetchBatches.push([messageRow(15_000, 82n)]);
    const sparseSession = await connect(sparse);
    const first = await sparseSession.fetchInitialPage(
      initialRequest({ beforeUid: 20_000, maxMessages: 2 }),
    );
    expect(first).toMatchObject({ lastUid: 10_000, complete: false });
    expect(first.messages.map((message) => message.uid)).toEqual([2, 9_000]);
    const second = await sparseSession.fetchInitialPage(
      initialRequest({
        afterUid: first.lastUid,
        beforeUid: 20_000,
        maxMessages: 2,
      }),
    );
    expect(second).toMatchObject({ lastUid: 19_999, complete: true });
    expect(second.messages.map((message) => message.uid)).toEqual([15_000]);
    expect(sparse.fetchCalls.map((call) => call.range)).toEqual([
      "1:10000",
      "10001:19999",
    ]);

    const dense = new FakeWire();
    dense.fetchBatches.push([
      messageRow(2, 90n),
      messageRow(3, 91n),
      messageRow(4, 92n),
    ]);
    const densePage = await (
      await connect(dense)
    ).fetchInitialPage(initialRequest({ beforeUid: 10_000, maxMessages: 2 }));
    expect(densePage).toMatchObject({ lastUid: 3, complete: false });
    expect(densePage.messages.map((message) => message.uid)).toEqual([2, 3]);
    expect(dense.fetchCalls[0]?.query).toEqual({
      uid: true,
      flags: true,
      envelope: true,
      bodyStructure: true,
      internalDate: true,
    });
    expect(dense.fetchCalls[0]?.query).not.toHaveProperty("source");
    expect(dense.fetchCalls[0]?.query).not.toHaveProperty("bodyParts");
  });

  it("uses QRESYNC SELECT plus UID FETCH CHANGEDSINCE, merges new mail, and ignores sequence EXPUNGE", async () => {
    const wire = new FakeWire();
    wire.mailbox = mailbox({ uidNext: 4, highestModseq: 20n });
    wire.qresyncMailbox = {
      ...mailbox({ uidNext: 6, highestModseq: 30n }),
      qresync: true,
    };
    wire.qresyncEvents = [
      { path: "INBOX", uid: 2, vanished: true, earlier: true },
      { path: "INBOX", seq: 4, vanished: false },
    ];
    wire.fetchBatches.push([messageRow(1, 25n, ["\\Seen", "\\Deleted"])]);
    wire.fetchBatches.push([messageRow(5, 30n)]);
    const page = await (
      await connect(wire)
    ).fetchIncrementalPage(incrementalRequest());

    expect(wire.mailboxOpenCalls[0]).toEqual({
      path: "INBOX",
      options: {
        readOnly: true,
        description: "memory-cortex-qresync",
        uidValidity: 10n,
        changedSince: 20n,
      },
    });
    expect(wire.fetchCalls).toMatchObject([
      { range: "1:3", options: { uid: true, changedSince: 20n } },
      { range: "4:5", options: { uid: true } },
    ]);
    expect(page).toMatchObject({
      uidValidity: "10",
      uidNext: 6,
      lastUid: 5,
      highestModSeq: "30",
      complete: true,
    });
    expect(page.changes.map((change) => change.type)).toEqual([
      "vanished",
      "upsert",
      "upsert",
    ]);
    expect(page.changes[0]).toEqual({
      type: "vanished",
      uid: 2,
      earlier: true,
    });
    expect(page.changes).not.toContainEqual(
      expect.objectContaining({ type: "vanished", uid: 4 }),
    );
    expect(page.changes[1]).toMatchObject({
      type: "upsert",
      message: { uid: 1, flags: ["\\Deleted", "\\Seen"] },
    });
  });

  it("fails closed on UIDVALIDITY changes and oversized incremental replays", async () => {
    const changed = new FakeWire();
    changed.qresyncMailbox = {
      ...mailbox({ uidValidity: 999n }),
      qresync: false,
    };
    await expect(
      (await connect(changed)).fetchIncrementalPage(incrementalRequest()),
    ).rejects.toMatchObject({ code: "cursor-expired", retryable: false });

    const oversized = new FakeWire();
    oversized.qresyncMailbox = {
      ...mailbox({ uidNext: 4, highestModseq: 30n }),
      qresync: true,
    };
    oversized.fetchBatches.push([
      messageRow(1, 21n),
      messageRow(2, 22n),
      messageRow(3, 23n),
    ]);
    await expect(
      (await connect(oversized)).fetchIncrementalPage(
        incrementalRequest({ maxChanges: 2 }),
      ),
    ).rejects.toMatchObject({ code: "response-too-large", retryable: false });
  });

  it("downloads only inline plain/html parts after metadata iteration and never fetches attachments or source", async () => {
    const wire = new FakeWire();
    wire.fetchBatches.push([
      messageRow(1, 20n, [], {
        type: "multipart/mixed",
        childNodes: [
          { part: "1", type: "text/plain", parameters: { charset: "utf-8" } },
          {
            part: "2",
            type: "application/octet-stream",
            disposition: "attachment",
            dispositionParameters: { filename: "payload.bin" },
          },
          { part: "3", type: "text/html", parameters: { charset: "utf-8" } },
        ],
      }),
    ]);
    wire.downloads.set("1", {
      contentType: "text/plain",
      chunks: [new TextEncoder().encode("plain")],
    });
    wire.downloads.set("3", {
      contentType: "text/html",
      chunks: [new TextEncoder().encode("<p>html</p>")],
    });
    const page = await (
      await connect(wire)
    ).fetchInitialPage(initialRequest({ beforeUid: 2, maxMessages: 10 }));
    expect(wire.downloadCalls).toEqual([]);
    const bodies = await readMime(page.messages[0]!.mime);
    expect(bodies).toEqual(["plain", "<p>html</p>"]);
    expect(wire.downloadCalls.map((call) => call.part)).toEqual(["1", "3"]);
    expect(wire.downloadCalls).not.toContainEqual(
      expect.objectContaining({ part: "2" }),
    );
    expect(wire.downloadCalls).not.toContainEqual(
      expect.objectContaining({ part: undefined }),
    );
    expect(wire.downloadCalls[0]?.options).toMatchObject({
      uid: true,
      maxBytes: 4_000_001,
      chunkSize: 65_536,
    });
  });

  it("rejects malformed MIME before download and bounds every body stream", async () => {
    const malformed = new FakeWire();
    malformed.fetchBatches.push([
      messageRow(1, 20n, [], { part: "1", type: "not-a-mime" }),
    ]);
    await expect(
      (await connect(malformed)).fetchInitialPage(
        initialRequest({ beforeUid: 2 }),
      ),
    ).rejects.toMatchObject({ code: "response-invalid" });
    expect(malformed.downloadCalls).toEqual([]);

    const oversized = new FakeWire();
    oversized.fetchBatches.push([messageRow(1, 20n)]);
    oversized.downloads.set("1", {
      contentType: "text/plain",
      chunks: [new Uint8Array(4_000_001)],
    });
    const page = await (
      await connect(oversized)
    ).fetchInitialPage(initialRequest({ beforeUid: 2 }));
    await expect(readMime(page.messages[0]!.mime)).rejects.toMatchObject({
      code: "response-too-large",
    });
  });

  it("closes the wire on connect, operation, and cancellation timeouts, then permits a fresh reconnect", async () => {
    const hangingConnect = new FakeWire();
    hangingConnect.connectHangs = true;
    const firstHealthy = new FakeWire();
    const factory = new QueueFactory([hangingConnect, firstHealthy]);
    const client = new ImapFlowClient(factory);
    await expect(
      client.connect(connectRequest(undefined, { timeoutMs: 5 })),
    ).rejects.toMatchObject({ code: "provider-unavailable", retryable: true });
    expect(hangingConnect.closeCalls).toBeGreaterThan(0);
    await expect(client.connect(connectRequest())).resolves.toBeDefined();
    expect(factory.options).toHaveLength(2);

    const hangingOperation = new FakeWire();
    hangingOperation.lockHangs = true;
    await expect(
      (await connect(hangingOperation)).snapshotFolder(
        "INBOX",
        context({ timeoutMs: 5 }),
      ),
    ).rejects.toMatchObject({ code: "provider-unavailable", retryable: true });
    expect(hangingOperation.closeCalls).toBeGreaterThan(0);

    const cancelledOperation = new FakeWire();
    cancelledOperation.lockHangs = true;
    await expect(
      (await connect(cancelledOperation)).snapshotFolder("INBOX", {
        timeoutMs: 30_000,
        cancellation: { cancelled: false, wait: async () => undefined },
      }),
    ).rejects.toMatchObject({ code: "provider-unavailable", retryable: false });
    expect(cancelledOperation.closeCalls).toBeGreaterThan(0);
  });
});

async function connect(wire: FakeWire) {
  return new ImapFlowClient(new QueueFactory([wire])).connect(connectRequest());
}

function connectRequest(
  credential: ImapConnectRequest["credential"] = {
    kind: "password",
    value: canary(9),
  },
  overrides: Partial<ImapConnectRequest> = {},
): ImapConnectRequest {
  return {
    host: "imap.example.test",
    port: 993,
    account: "mailbox" + "@" + "example.test",
    credential,
    tls: {
      mode: "implicit-tls",
      allowStartTls: false,
      rejectUnauthorized: true,
      serverName: "imap.example.test",
      minimumVersion: "TLSv1.2",
    },
    timeoutMs: 30_000,
    cancellation: NEVER_CANCELLED,
    ...overrides,
  };
}

function context(
  overrides: Partial<ImapOperationContext> = {},
): ImapOperationContext {
  return { timeoutMs: 30_000, cancellation: NEVER_CANCELLED, ...overrides };
}

function initialRequest(
  overrides: Partial<ImapInitialPageRequest> = {},
): ImapInitialPageRequest {
  return {
    folder: "INBOX",
    uidValidity: "10",
    afterUid: 0,
    beforeUid: 100,
    maxMessages: 100,
    fetchPolicy: FETCH_POLICY,
    ...context(),
    ...overrides,
  };
}

function incrementalRequest(
  overrides: Partial<ImapIncrementalPageRequest> = {},
): ImapIncrementalPageRequest {
  return {
    folder: "INBOX",
    checkpoint: {
      uidValidity: "10",
      uidNext: 4,
      lastUid: 3,
      highestModSeq: "20",
    },
    maxChanges: 100,
    fetchPolicy: FETCH_POLICY,
    ...context(),
    ...overrides,
  };
}

function mailbox(overrides: Partial<MailboxObject> = {}): MailboxObject {
  return {
    path: "INBOX",
    delimiter: "/",
    flags: new Set(),
    uidValidity: 10n,
    uidNext: 100,
    highestModseq: 20n,
    exists: 2,
    readOnly: true,
    ...overrides,
  };
}

function messageRow(
  uid: number,
  modseq: bigint,
  flags: readonly string[] = [],
  bodyStructure: MessageStructureObject = {
    part: "1",
    type: "text/plain",
    parameters: { charset: "utf-8" },
  },
): FetchMessageObject {
  return {
    seq: uid,
    uid,
    modseq,
    flags: new Set(flags),
    internalDate: new Date("2026-07-12T12:00:00.000Z"),
    envelope: {
      date: new Date("2026-07-12T12:00:00.000Z"),
      subject: `Subject ${uid}`,
      from: [{ name: "Sender", address: "sender" + "@" + "example.test" }],
      to: [
        {
          name: "Recipient",
          address: "recipient" + "@" + "example.test",
        },
      ],
    },
    bodyStructure,
  };
}

async function readMime(part: ImapMimePart): Promise<string[]> {
  const output: string[] = [];
  if (part.content !== undefined) {
    const chunks: Uint8Array[] = [];
    for await (const chunk of part.content) chunks.push(chunk);
    const length = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
    const joined = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    output.push(new TextDecoder().decode(joined));
  }
  for (const child of part.parts ?? []) output.push(...(await readMime(child)));
  return output;
}

function canary(seed: number): string {
  let value = "";
  for (let index = 0; index < 48; index += 1) {
    value += String.fromCharCode(65 + ((seed * 17 + index * 11) % 26));
  }
  return value;
}
