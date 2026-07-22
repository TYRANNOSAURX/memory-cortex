import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  ConnectorCheckpointSchema,
  LedgerCommandEnvelopeSchema,
  LedgerCommandResultSchema,
  createSpaceContext,
  type ConnectorCheckpoint,
  type ConnectorStateStore,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type SingleWriter,
  type SourceConnector,
  type SpaceContext,
} from "@memory-cortex/contracts";
import { SourceConnectorError } from "@memory-cortex/connector-sdk";
import {
  ConnectorHost,
  ConnectorHostError,
} from "@memory-cortex/connector-host";
import { GmailMailConnector } from "@memory-cortex/connectors-gmail";
import { MicrosoftGraphMailConnector } from "@memory-cortex/connectors-graph";
import {
  ImapFlowClient,
  ImapMailConnector,
} from "@memory-cortex/connectors-imap";
import { scrubText } from "@memory-cortex/core";

import {
  NodeConnectorAuthStateStore,
  OsScopedSecretStore,
} from "./connector-auth-state.js";
import {
  imapCredentialKey,
  parseImapCredential,
} from "./connector-authorization.js";
import type { PersistentCredentialPort } from "./cloudflare-driver.js";
import type { CliInstallConfig, ConnectorInstanceConfig } from "./config.js";
import { CliRuntimeError, cliError } from "./errors.js";
import { NodeClock, NodeJsonHasher } from "./node-runtime.js";
import { createOAuthManager, oauthProvider } from "./oauth-node.js";
import type { InstalledRuntimeConfig } from "./runtime-config.js";
import { runtimeSpace } from "./runtime-config.js";
import { acquireNonceLeaseLock } from "./state-store.js";

const MAX_CURSOR_BYTES = 2 * 1_024 * 1_024;
const MAX_WRITER_RESPONSE_BYTES = 2 * 1_024 * 1_024;

export interface ConnectorSyncResult {
  readonly connectorInstanceId: string;
  readonly status: "ready" | "reauth-required";
  readonly code: "connector-ready" | "connector-reauth-required";
  readonly attempts: number;
  readonly pages: number;
  readonly events: number;
}

export async function runConnectorSync(options: {
  readonly config: CliInstallConfig;
  readonly runtime: InstalledRuntimeConfig;
  readonly stateDirectory: string;
  readonly persistentCredentials: PersistentCredentialPort;
  readonly fetch: typeof globalThis.fetch;
  readonly connectorFactory?:
    ((config: ConnectorInstanceConfig) => SourceConnector) | undefined;
}): Promise<readonly ConnectorSyncResult[]> {
  const hasher = new NodeJsonHasher();
  const clock = new NodeClock();
  const authState = new NodeConnectorAuthStateStore(
    join(
      options.stateDirectory,
      `${options.config.installId}.connector-auth.json`,
    ),
  );
  const secrets = new OsScopedSecretStore(
    options.config.installId,
    options.persistentCredentials,
    authState,
  );
  const cursorStore = new NodeConnectorCursorStore(
    join(options.stateDirectory, "connector-cursors", options.config.installId),
  );
  const results: ConnectorSyncResult[] = [];
  for (const connectorConfig of options.config.connectorConfigs) {
    const installedSpace = runtimeSpace(
      options.runtime,
      connectorConfig.spaceKey,
    );
    const ingestCredentialKey = installedSpace.credentialKeys.ingest;
    if (ingestCredentialKey === undefined)
      throw cliError("credential-unavailable");
    const space = createSpaceContext({
      spaceId: `local-connector:${connectorConfig.spaceKey}`,
      principalId: `local-connector:${connectorConfig.connectorInstanceId}`,
      authority: "connector",
      capabilities: ["source:read", "source:manage"],
    });
    const connector =
      options.connectorFactory?.(connectorConfig) ??
      createConnector({
        installId: options.config.installId,
        config: connectorConfig,
        authState,
        secrets,
        persistentCredentials: options.persistentCredentials,
        fetch: options.fetch,
        clock,
        hasher,
      });
    const writer = new RemoteConnectorSingleWriter({
      endpoint: options.runtime.endpoint,
      credentialKey: ingestCredentialKey,
      credentials: options.persistentCredentials,
      fetch: options.fetch,
      space,
    });
    const diagnostics: string[] = [];
    const host = new ConnectorHost({
      space,
      connector,
      connectorState: cursorStore,
      writer,
      hasher,
      clock,
      chunkOptions: {
        targetChars: 4_000,
        maxChars: 8_000,
        overlapChars: 200,
      },
      diagnosticSink: {
        record(value) {
          diagnostics.push(`${value.phase}:${value.code}:${value.disposition}`);
        },
      },
    });
    try {
      const auth = await host.authenticate({
        config: {
          connectorInstanceId: connector.instanceId,
          settings: {},
        },
      });
      if (auth.status === "reauth-required") {
        results.push({
          connectorInstanceId: connector.instanceId,
          status: "reauth-required",
          code: "connector-reauth-required",
          attempts: 0,
          pages: 0,
          events: 0,
        });
        continue;
      }
      const summary = await host.run();
      if (summary.stopReason !== undefined) {
        throw cliError("connector-unhealthy", false);
      }
      results.push({
        connectorInstanceId: connector.instanceId,
        status: "ready",
        code: "connector-ready",
        attempts: summary.attempts,
        pages: summary.pagesCommitted,
        events: summary.eventsCommitted,
      });
    } catch (error) {
      void diagnostics;
      if (error instanceof CliRuntimeError) throw error;
      if (reauthorizationFailure(error, connectorConfig.kind)) {
        await persistReauthorizationRequired({
          config: connectorConfig,
          installId: options.config.installId,
          authState,
          persistentCredentials: options.persistentCredentials,
        });
        results.push({
          connectorInstanceId: connector.instanceId,
          status: "reauth-required",
          code: "connector-reauth-required",
          attempts: 0,
          pages: 0,
          events: 0,
        });
        continue;
      }
      throw cliError("connector-unhealthy", true);
    }
  }
  return Object.freeze(results);
}

function reauthorizationFailure(
  error: unknown,
  kind: ConnectorInstanceConfig["kind"],
): boolean {
  return (
    error instanceof ConnectorHostError &&
    (error.code === "authentication-failed" ||
      (error.code === "permission-denied" && kind !== "imap"))
  );
}

async function persistReauthorizationRequired(options: {
  readonly config: ConnectorInstanceConfig;
  readonly installId: string;
  readonly authState: NodeConnectorAuthStateStore;
  readonly persistentCredentials: PersistentCredentialPort;
}): Promise<void> {
  if (options.config.kind === "imap") {
    await options.persistentCredentials.delete(
      imapCredentialKey(options.installId, options.config.connectorInstanceId),
    );
    return;
  }
  await options.authState.markReauthRequired(
    options.config.connectorInstanceId,
  );
}

class RemoteConnectorSingleWriter implements SingleWriter {
  readonly #endpoint: string;
  constructor(
    private readonly options: {
      readonly endpoint: string;
      readonly credentialKey: string;
      readonly credentials: PersistentCredentialPort;
      readonly fetch: typeof globalThis.fetch;
      readonly space: SpaceContext;
    },
  ) {
    const endpoint = new URL(options.endpoint);
    endpoint.pathname = "/connectors/v1/ledger";
    endpoint.search = "";
    endpoint.hash = "";
    this.#endpoint = endpoint.toString();
  }

  async submit(
    space: SpaceContext,
    rawEnvelope: LedgerCommandEnvelope,
  ): Promise<LedgerCommandResult> {
    if (space !== this.options.space)
      throw new TypeError("Connector writer space changed");
    const envelope = LedgerCommandEnvelopeSchema.parse(rawEnvelope);
    assertScrubbed(envelope);
    const credential = await this.options.credentials.get(
      this.options.credentialKey,
    );
    try {
      const access = parseAccessCredential(credential);
      const response = await this.options.fetch(this.#endpoint, {
        method: "POST",
        redirect: "manual",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "CF-Access-Client-ID": access.clientId,
          "CF-Access-Client-Secret": access.clientSecret,
        },
        body: JSON.stringify({
          format: "memory-cortex/connector-ledger",
          version: 1,
          envelope,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status !== 200) throw new TypeError("Writer unavailable");
      const declared = Number(response.headers.get("Content-Length") ?? 0);
      if (Number.isFinite(declared) && declared > MAX_WRITER_RESPONSE_BYTES)
        throw new TypeError("Writer response invalid");
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_WRITER_RESPONSE_BYTES)
        throw new TypeError("Writer response invalid");
      const receipt = JSON.parse(text) as unknown;
      if (
        !record(receipt) ||
        Object.keys(receipt).sort().join(",") !== "format,result,version" ||
        receipt["format"] !== "memory-cortex/connector-ledger-result" ||
        receipt["version"] !== 1
      )
        throw new TypeError("Writer response invalid");
      return LedgerCommandResultSchema.parse(receipt["result"]);
    } finally {
      credential.fill(0);
    }
  }
}

export class NodeConnectorCursorStore implements ConnectorStateStore {
  constructor(private readonly directory: string) {}

  async load(
    space: SpaceContext,
    connectorId: string,
  ): Promise<ConnectorCheckpoint | null> {
    const path = this.#path(space, connectorId);
    return readCheckpoint(path);
  }

  async commit(
    space: SpaceContext,
    rawCheckpoint: ConnectorCheckpoint,
  ): Promise<void> {
    const checkpoint = ConnectorCheckpointSchema.parse(rawCheckpoint);
    const path = this.#path(space, checkpoint.connectorId);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const lock = await acquireNonceLeaseLock({
      path: `${path}.lock`,
      attempts: 50,
      delayMs: 20,
      leaseMs: 30_000,
    });
    try {
      const prior = await readCheckpoint(path);
      if (prior !== null) {
        if (
          checkpoint.cursor.sequence < prior.cursor.sequence ||
          (checkpoint.cursor.sequence === prior.cursor.sequence &&
            JSON.stringify(checkpoint) !== JSON.stringify(prior))
        )
          throw cliError("state-invalid");
        if (JSON.stringify(checkpoint) === JSON.stringify(prior)) return;
      }
      await writeCheckpoint(path, checkpoint);
    } finally {
      await lock.release();
    }
  }

  #path(space: SpaceContext, connectorId: string): string {
    const digest = createHash("sha256")
      .update("memory-cortex:connector-cursor:v1\0")
      .update(space.spaceId)
      .update("\0")
      .update(connectorId)
      .digest("hex");
    return join(this.directory, `${digest}.json`);
  }
}

function createConnector(options: {
  readonly installId: string;
  readonly config: ConnectorInstanceConfig;
  readonly authState: NodeConnectorAuthStateStore;
  readonly secrets: OsScopedSecretStore;
  readonly persistentCredentials: PersistentCredentialPort;
  readonly fetch: typeof globalThis.fetch;
  readonly clock: NodeClock;
  readonly hasher: NodeJsonHasher;
}): SourceConnector {
  const config = options.config;
  if (config.kind === "gmail" || config.kind === "microsoft-graph") {
    const provider = oauthProvider(config.kind);
    const regular = createOAuthManager({
      connectorInstanceId: config.connectorInstanceId,
      provider,
      clientId: config.clientId,
      state: options.authState,
      secrets: options.secrets,
      fetch: options.fetch,
      clock: options.clock,
    });
    const forced = createOAuthManager({
      connectorInstanceId: config.connectorInstanceId,
      provider,
      clientId: config.clientId,
      state: options.authState,
      secrets: options.secrets,
      fetch: options.fetch,
      clock: options.clock,
      refreshSkewMs: 24 * 60 * 60 * 1_000,
    });
    const accessTokens = {
      async getAccessToken({
        forceRefresh,
      }: {
        readonly forceRefresh: boolean;
      }) {
        const bytes = await (forceRefresh ? forced : regular).accessToken();
        try {
          return new TextDecoder("utf8", { fatal: true }).decode(bytes);
        } finally {
          bytes.fill(0);
        }
      },
    };
    if (config.kind === "gmail")
      return new GmailMailConnector({
        config: {
          connectorInstanceId: config.connectorInstanceId,
          userId: config.userId,
          labelId: config.labelId,
          source: config.source,
        },
        accessTokens,
        fetch: connectorFetch(options.fetch),
        hasher: options.hasher,
        clock: options.clock,
      });
    return new MicrosoftGraphMailConnector({
      config: {
        connectorInstanceId: config.connectorInstanceId,
        cloud: "global",
        mailbox: { kind: "me" },
        folderId: config.folderId,
        source: config.source,
      },
      accessTokens,
      fetch: connectorFetch(options.fetch),
      hasher: options.hasher,
      clock: options.clock,
    });
  }
  const credentialKey = imapCredentialKey(
    options.installId,
    config.connectorInstanceId,
  );
  return new ImapMailConnector({
    config: {
      connectorInstanceId: config.connectorInstanceId,
      host: config.host,
      port: config.port,
      account: config.account,
      folders: config.folders,
      source: config.source,
    },
    secrets: {
      async getCredential() {
        let bytes: Uint8Array;
        try {
          bytes = await options.persistentCredentials.get(credentialKey);
        } catch {
          throw new SourceConnectorError("provider-unavailable", true);
        }
        try {
          try {
            return parseImapCredential(bytes, config.authMode);
          } catch {
            throw new SourceConnectorError("authentication-failed", false);
          }
        } finally {
          bytes.fill(0);
        }
      },
    },
    client: new ImapFlowClient(),
    hasher: options.hasher,
    clock: options.clock,
    cancellation: {
      cancelled: false,
      wait: () => new Promise<void>(() => undefined),
    },
  });
}

function connectorFetch(fetch: typeof globalThis.fetch) {
  return async (
    url: string,
    request: {
      readonly headers: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal | undefined;
    },
  ) => {
    const timeout = AbortSignal.timeout(30_000);
    const signal =
      request.signal === undefined
        ? timeout
        : AbortSignal.any([request.signal, timeout]);
    const response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      headers: request.headers,
      signal,
    });
    return {
      status: response.status,
      headers: { get: (name: string) => response.headers.get(name) },
      body: responseBytes(response),
      cancelBody: () => response.body?.cancel(),
    };
  };
}

async function* responseBytes(response: Response): AsyncIterable<Uint8Array> {
  if (response.body === null) return;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return;
      yield next.value;
    }
  } finally {
    reader.releaseLock();
  }
}

function assertScrubbed(value: unknown): void {
  const pending = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      const scrubbed = scrubText(current, "body");
      if (scrubbed.quarantined || scrubbed.findings.length > 0)
        throw new TypeError("Connector envelope was refused");
    } else if (Array.isArray(current)) pending.push(...current);
    else if (record(current)) pending.push(...Object.values(current));
  }
}

function parseAccessCredential(bytes: Uint8Array): {
  readonly clientId: string;
  readonly clientSecret: string;
} {
  const value = JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(bytes),
  ) as unknown;
  if (
    !record(value) ||
    Object.keys(value).sort().join(",") !== "clientId,clientSecret" ||
    !safeSecret(value["clientId"]) ||
    !safeSecret(value["clientSecret"])
  )
    throw cliError("credential-unavailable");
  return { clientId: value["clientId"], clientSecret: value["clientSecret"] };
}

async function readCheckpoint(
  path: string,
): Promise<ConnectorCheckpoint | null> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      (metadata.mode & 0o777) !== 0o600 ||
      metadata.size > MAX_CURSOR_BYTES
    )
      throw cliError("state-permissions");
    const bytes = Buffer.alloc(metadata.size + 1);
    const read = await handle.read(bytes, 0, bytes.byteLength, 0);
    if (read.bytesRead !== metadata.size) throw cliError("state-invalid");
    return ConnectorCheckpointSchema.parse(
      JSON.parse(bytes.subarray(0, read.bytesRead).toString("utf8")),
    );
  } catch (error) {
    if (nodeError(error, "ENOENT")) return null;
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    throw cliError("state-invalid");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function writeCheckpoint(
  path: string,
  checkpoint: ConnectorCheckpoint,
): Promise<void> {
  const serialized = `${JSON.stringify(checkpoint, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_CURSOR_BYTES)
    throw cliError("state-invalid");
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  let handle;
  try {
    handle = await open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(serialized, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
  } catch {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw cliError("state-write-failed", true);
  }
}

function safeSecret(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 8 &&
    value.length <= 4_096 &&
    ![...value].some((character) => character.charCodeAt(0) <= 31)
  );
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nodeError(value: unknown, code: string): boolean {
  return value instanceof Error && "code" in value && value.code === code;
}
