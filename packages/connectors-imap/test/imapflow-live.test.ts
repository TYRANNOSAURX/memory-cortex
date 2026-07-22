import process from "node:process";

import { expect, it } from "vitest";

import {
  ImapFlowClient,
  type ImapCancellationSignal,
  type ImapConnectorConfig,
  type ImapCredential,
  type ImapIncrementalCheckpoint,
  type ImapMimePart,
  type ImapSecretProvider,
} from "../src/index.js";

const LIVE_FIXTURE_MODULE = process.env["MEMORY_CORTEX_IMAP_LIVE_FIXTURE"];
const LIVE_TIMEOUT_MS = 30_000;
const LIVE_CANCELLATION: ImapCancellationSignal = {
  cancelled: false,
  wait: () => new Promise<void>(() => undefined),
};
const LIVE_FETCH_POLICY = {
  peek: true as const,
  bodyParts: "inline-text-only" as const,
  includeAttachments: false as const,
  includeHeaders: true as const,
  includeFlags: true as const,
  includeModSeq: true as const,
};

/** Provider-owned mutation driver for a disposable synthetic mailbox. */
export interface ImapLiveMailboxDriver {
  prepare(): Promise<void>;
  changeFlags(): Promise<void>;
  deliver(): Promise<void>;
  expunge(): Promise<void>;
  resetUidValidity?(): Promise<void>;
  cleanup(): Promise<void>;
}

/** Secrets stay behind this injected provider and are never printed or returned. */
export interface ImapLiveFixture {
  readonly config: Omit<ImapConnectorConfig, "connectorInstanceId" | "source">;
  readonly secrets: ImapSecretProvider;
  readonly mailbox: ImapLiveMailboxDriver;
}

export async function runImapFlowLiveGate(
  fixture: ImapLiveFixture,
): Promise<void> {
  let credential: ImapCredential;
  try {
    credential = await fixture.secrets.getCredential({
      host: fixture.config.host,
      account: fixture.config.account,
      forceRefresh: false,
      timeoutMs: 30_000,
      cancellation: {
        cancelled: false,
        wait: () => new Promise<void>(() => undefined),
      },
    });
  } catch {
    throw new Error("IMAP live secret provider failed");
  }
  const connect = () =>
    new ImapFlowClient().connect({
      host: fixture.config.host,
      port: fixture.config.port,
      account: fixture.config.account,
      credential,
      tls: {
        mode: "implicit-tls",
        allowStartTls: false,
        rejectUnauthorized: true,
        serverName: fixture.config.host,
        minimumVersion: "TLSv1.2",
      },
      timeoutMs: LIVE_TIMEOUT_MS,
      cancellation: LIVE_CANCELLATION,
    });
  const operation = {
    timeoutMs: LIVE_TIMEOUT_MS,
    cancellation: LIVE_CANCELLATION,
  };
  const folder = fixture.config.folders[0];
  if (folder === undefined) throw new Error("IMAP live folder missing");

  await fixture.mailbox.prepare();
  try {
    const initialSession = await connect();
    const snapshot = await initialSession.snapshotFolder(folder, operation);
    await initialSession.security(operation);
    await initialSession.capabilities(operation);
    let afterUid = 0;
    for (;;) {
      const page = await initialSession.fetchInitialPage({
        folder,
        uidValidity: snapshot.uidValidity,
        afterUid,
        beforeUid: snapshot.uidNext,
        maxMessages: 100,
        fetchPolicy: LIVE_FETCH_POLICY,
        ...operation,
      });
      for (const message of page.messages) {
        await consumeMime(message.mime);
      }
      afterUid = page.lastUid;
      if (page.complete) break;
    }
    initialSession.close();

    await fixture.mailbox.changeFlags();
    await fixture.mailbox.deliver();
    await fixture.mailbox.expunge();

    const checkpoint: ImapIncrementalCheckpoint = {
      uidValidity: snapshot.uidValidity,
      uidNext: snapshot.uidNext,
      lastUid: snapshot.uidNext - 1,
      highestModSeq: snapshot.highestModSeq,
    };
    const incrementalSession = await connect();
    const incremental = await incrementalSession.fetchIncrementalPage({
      folder,
      checkpoint,
      maxChanges: 100,
      fetchPolicy: LIVE_FETCH_POLICY,
      ...operation,
    });
    incrementalSession.close();
    if (
      !incremental.changes.some((change) => change.type === "upsert") ||
      !incremental.changes.some((change) => change.type === "vanished")
    ) {
      throw new Error("IMAP live incremental invariants failed");
    }

    if (fixture.mailbox.resetUidValidity !== undefined) {
      await fixture.mailbox.resetUidValidity();
      const resetSession = await connect();
      let resetCode: string | undefined;
      try {
        await resetSession.fetchIncrementalPage({
          folder,
          checkpoint: {
            uidValidity: incremental.uidValidity,
            uidNext: incremental.uidNext,
            lastUid: incremental.lastUid,
            highestModSeq: incremental.highestModSeq,
          },
          maxChanges: 100,
          fetchPolicy: LIVE_FETCH_POLICY,
          ...operation,
        });
      } catch (error) {
        resetCode = safeCode(error);
      } finally {
        resetSession.close();
      }
      if (resetCode !== "cursor-expired") {
        throw new Error("IMAP live UIDVALIDITY invariant failed");
      }
    }
  } finally {
    await fixture.mailbox.cleanup();
  }
}

it.runIf(LIVE_FIXTURE_MODULE !== undefined)(
  "passes the opt-in synthetic mailbox live gate",
  async () => {
    if (LIVE_FIXTURE_MODULE === undefined) return;
    const loaded: unknown = await import(LIVE_FIXTURE_MODULE);
    if (!isRecord(loaded) || !isLiveFixture(loaded["fixture"])) {
      throw new Error("IMAP live fixture module is invalid");
    }
    await expect(
      runImapFlowLiveGate(loaded["fixture"]),
    ).resolves.toBeUndefined();
  },
  180_000,
);

async function* emptyBytes(): AsyncIterable<Uint8Array> {}

async function consumeMime(part: ImapMimePart): Promise<void> {
  for await (const _chunk of part.content ?? emptyBytes()) {
    // Consumption is the live gate for bounded body streaming.
  }
  for (const child of part.parts ?? []) await consumeMime(child);
}

function safeCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error["code"] === "string"
    ? error["code"]
    : undefined;
}

function isLiveFixture(value: unknown): value is ImapLiveFixture {
  return (
    isRecord(value) &&
    isRecord(value["config"]) &&
    isRecord(value["secrets"]) &&
    typeof value["secrets"]["getCredential"] === "function" &&
    isRecord(value["mailbox"]) &&
    typeof value["mailbox"]["prepare"] === "function" &&
    typeof value["mailbox"]["changeFlags"] === "function" &&
    typeof value["mailbox"]["deliver"] === "function" &&
    typeof value["mailbox"]["expunge"] === "function" &&
    typeof value["mailbox"]["cleanup"] === "function"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
