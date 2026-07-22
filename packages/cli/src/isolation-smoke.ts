import { randomBytes } from "node:crypto";

import {
  RemoteStreamableHttpClient,
  type SecretCredentialHeaderProvider,
} from "@memory-cortex/mcp";

import type { PersistentCredentialPort } from "./cloudflare-driver.js";
import { cliError } from "./errors.js";
import type {
  InstalledRuntimeConfig,
  InstalledRuntimeSpace,
} from "./runtime-config.js";

const REQUIRED_TOOLS = new Set([
  "memory.get",
  "memory.search",
  "memory.remember",
  "memory.retract",
  "memory.provenance",
  "memory.pending",
  "memory.promote",
  "search.search",
  "search.open",
  "search.similar",
]);

export interface IsolationSmokePort {
  verify(config: InstalledRuntimeConfig): Promise<void>;
  verifySingleSpace(
    config: InstalledRuntimeConfig,
    temporary: {
      readonly key: string;
      readonly displayName: string;
      readonly interactiveCredentialKey: string;
    },
  ): Promise<void>;
}

export interface RemoteIsolationSmokeRetryOptions {
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((milliseconds: number) => Promise<void>) | undefined;
  readonly endpointTimeoutMs?: number | undefined;
  readonly projectionTimeoutMs?: number | undefined;
  readonly semanticTimeoutMs?: number | undefined;
  readonly initialDelayMs?: number | undefined;
  readonly maximumDelayMs?: number | undefined;
  readonly convergenceTimeoutMs?: number | undefined;
  readonly attemptLimit?: number | undefined;
  readonly cleanupAttemptLimit?: number | undefined;
  readonly scheduleTimeout?:
    ((callback: () => void, milliseconds: number) => unknown) | undefined;
  readonly cancelTimeout?: ((handle: unknown) => void) | undefined;
}

interface RetryPolicy {
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
  readonly endpointTimeoutMs: number;
  readonly projectionTimeoutMs: number;
  readonly semanticTimeoutMs: number;
  readonly initialDelayMs: number;
  readonly maximumDelayMs: number;
  readonly convergenceTimeoutMs: number;
  readonly attemptLimit: number;
  readonly cleanupAttemptLimit: number;
  readonly scheduleTimeout: (
    callback: () => void,
    milliseconds: number,
  ) => unknown;
  readonly cancelTimeout: (handle: unknown) => void;
}

interface DeadlineClient {
  forward(message: unknown, deadline: number): Promise<readonly unknown[]>;
}

interface TrackedFact {
  readonly client: DeadlineClient;
  readonly readClient: DeadlineClient;
  readonly factId: string;
  readonly marker: string;
  readonly entityId: string;
  readonly ownerKey: string;
  documentId: string | undefined;
}

interface AttemptSpace {
  readonly key: string;
  readonly interactive: DeadlineClient;
  readonly sessionMiner?: DeadlineClient | undefined;
}

type RememberRecoverySurface = "exact" | "pending";

class IsolationCleanupError extends Error {}
class AmbiguousToolCallError extends Error {}

class DeadlineRemoteClient implements DeadlineClient {
  readonly #client: RemoteStreamableHttpClient;
  readonly #fetch: typeof globalThis.fetch;
  readonly #retry: RetryPolicy;
  #activeDeadline: number | null = null;
  #tail: Promise<void> = Promise.resolve();

  constructor(options: {
    readonly endpoint: string;
    readonly fetch: typeof globalThis.fetch;
    readonly credentials: SecretCredentialHeaderProvider;
    readonly retry: RetryPolicy;
  }) {
    this.#fetch = options.fetch;
    this.#retry = options.retry;
    this.#client = new RemoteStreamableHttpClient({
      endpoint: options.endpoint,
      fetch: (input, init) => this.#deadlineFetch(input, init),
      credentials: options.credentials,
      diagnostics: { report() {} },
      now: options.retry.now,
    });
  }

  async forward(
    message: unknown,
    deadline: number,
  ): Promise<readonly unknown[]> {
    let release: (() => void) | undefined;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prior = this.#tail;
    this.#tail = prior.then(() => turn);
    await prior;
    try {
      assertTimeRemaining(this.#retry, deadline);
      this.#activeDeadline = deadline;
      return await this.#client.forward(message);
    } finally {
      this.#activeDeadline = null;
      release?.();
    }
  }

  async #deadlineFetch(input: string, init: RequestInit): Promise<Response> {
    const deadline = this.#activeDeadline;
    if (deadline === null) throw cliError("isolation-failed");
    const remaining = remainingMilliseconds(this.#retry, deadline);
    const controller = new AbortController();
    const upstream = init.signal;
    const abortFromUpstream = (): void => controller.abort(upstream?.reason);
    if (upstream?.aborted === true) abortFromUpstream();
    else upstream?.addEventListener("abort", abortFromUpstream, { once: true });
    let timeout: unknown;
    const deadlineFailure = new Promise<Response>((_resolve, reject) => {
      timeout = this.#retry.scheduleTimeout(() => {
        const failure = new Error("deadline-exceeded");
        controller.abort(failure);
        reject(failure);
      }, remaining);
    });
    try {
      return await Promise.race([
        this.#fetch(input, { ...init, signal: controller.signal }),
        deadlineFailure,
      ]);
    } finally {
      this.#retry.cancelTimeout(timeout);
      upstream?.removeEventListener("abort", abortFromUpstream);
    }
  }
}

/**
 * Black-box post-deploy gate. It writes the same logical identity in every
 * configured space, then proves foreign opaque IDs are absent from every
 * black-box read surface before any client registration is changed.
 */
export class RemoteIsolationSmoke implements IsolationSmokePort {
  readonly #retry: RetryPolicy;

  constructor(
    private readonly credentials: PersistentCredentialPort,
    private readonly fetch: typeof globalThis.fetch,
    retry: RemoteIsolationSmokeRetryOptions = {},
  ) {
    this.#retry = retryPolicy(retry);
  }

  async verify(config: InstalledRuntimeConfig): Promise<void> {
    if (config.spaces.length < 2) return;
    await this.#retryBlackBoxAttempt(() => this.#verifyAttempt(config));
  }

  async verifySingleSpace(
    config: InstalledRuntimeConfig,
    temporary: {
      readonly key: string;
      readonly displayName: string;
      readonly interactiveCredentialKey: string;
    },
  ): Promise<void> {
    const real = config.spaces[0];
    if (real === undefined || config.spaces.length !== 1)
      throw cliError("isolation-failed");
    await this.#retryBlackBoxAttempt(() =>
      this.#verifySingleAttempt(config, real, temporary),
    );
  }

  async #verifyAttempt(config: InstalledRuntimeConfig): Promise<void> {
    const canary = randomBytes(16).toString("hex");
    const spaces: AttemptSpace[] = [];
    // Fresh Cloudflare Access and Durable Object routes can serialize session
    // creation. Establish sessions one at a time to avoid synchronized
    // initialization timeouts; the black-box isolation probes remain parallel.
    for (const space of config.spaces)
      spaces.push(await this.#attemptSpace(config.endpoint, space));
    const tracked: TrackedFact[] = [];
    await this.#withCleanup(tracked, async () => {
      const interactive: TrackedFact[] = [];
      for (const [index, space] of spaces.entries()) {
        const fact = await createTrackedFact(
          space.interactive,
          space.key,
          `memory-cortex-isolation-${canary}-${index + 1}`,
          `isolation-canary-${canary}`,
          "/installer/isolation",
          "exact",
          space.interactive,
          tracked,
          this.#retry,
        );
        fact.documentId = await indexedDocumentId(
          space.interactive,
          fact.marker,
          fact.factId,
          this.#retry,
        );
        interactive.push(fact);
      }
      if (config.profile !== "exact-only") {
        const semantic = await Promise.allSettled(
          interactive.map((fact) =>
            waitForSemanticVisible(fact.client, fact, this.#retry),
          ),
        );
        if (semantic.some(({ status }) => status === "rejected"))
          throw cliError("isolation-failed");
      }
      for (const [index, space] of spaces.entries()) {
        const foreign = interactive[(index + 1) % interactive.length];
        if (foreign === undefined || foreign.documentId === undefined)
          throw cliError("isolation-failed");
        await assertForeignHidden(
          space.interactive,
          {
            factId: foreign.factId,
            documentId: foreign.documentId,
            marker: foreign.marker,
          },
          this.#retry,
        );
      }
      const pending = await this.#pendingCanaries(spaces, canary, tracked);
      if (config.profile !== "exact-only" && pending.length !== spaces.length) {
        throw cliError("isolation-failed");
      }
      if (pending.length === 0 && config.profile === "exact-only") {
        // Endpoint-shape and scope sanity only. Interactive canaries are not
        // pending-eligible, so this is not lower-authority isolation proof.
        for (const [index, space] of spaces.entries()) {
          const foreign = interactive[(index + 1) % interactive.length];
          if (foreign === undefined) throw cliError("isolation-failed");
          await assertPendingHidden(space.interactive, foreign, this.#retry);
        }
      } else {
        for (const space of spaces) {
          for (const foreign of pending.filter(
            (fact) => fact.ownerKey !== space.key,
          ))
            await assertPendingHidden(space.interactive, foreign, this.#retry);
        }
      }
    });
  }

  async #verifySingleAttempt(
    config: InstalledRuntimeConfig,
    real: InstalledRuntimeSpace,
    temporary: {
      readonly key: string;
      readonly displayName: string;
      readonly interactiveCredentialKey: string;
    },
  ): Promise<void> {
    const canary = randomBytes(16).toString("hex");
    const realSpace = await this.#attemptSpace(config.endpoint, real);
    const temporaryClient = await this.#client(
      config.endpoint,
      temporary.interactiveCredentialKey,
    );
    const tracked: TrackedFact[] = [];
    await this.#withCleanup(tracked, async () => {
      const fact = await createTrackedFact(
        realSpace.interactive,
        realSpace.key,
        `memory-cortex-isolation-${canary}-real`,
        `isolation-canary-${canary}`,
        "/installer/isolation",
        "exact",
        realSpace.interactive,
        tracked,
        this.#retry,
      );
      fact.documentId = await indexedDocumentId(
        realSpace.interactive,
        fact.marker,
        fact.factId,
        this.#retry,
      );
      if (config.profile !== "exact-only") {
        await waitForSemanticVisible(realSpace.interactive, fact, this.#retry);
      }
      await assertForeignHidden(
        temporaryClient,
        {
          factId: fact.factId,
          documentId: fact.documentId,
          marker: fact.marker,
        },
        this.#retry,
      );
      const pending = await this.#pendingCanaries([realSpace], canary, tracked);
      const lowerAuthority = pending[0];
      if (lowerAuthority !== undefined) {
        await assertPendingHidden(temporaryClient, lowerAuthority, this.#retry);
      } else if (config.profile === "exact-only") {
        await assertPendingHidden(temporaryClient, fact, this.#retry);
      } else {
        throw cliError("isolation-failed");
      }
    });
  }

  async #pendingCanaries(
    spaces: readonly AttemptSpace[],
    canary: string,
    tracked: TrackedFact[],
  ): Promise<TrackedFact[]> {
    const pending: TrackedFact[] = [];
    for (const [index, space] of spaces.entries()) {
      if (space.sessionMiner === undefined) continue;
      const fact = await createTrackedFact(
        space.sessionMiner,
        space.key,
        `memory-cortex-pending-${canary}-${index + 1}`,
        `isolation-pending-canary-${canary}`,
        "/installer/isolation/pending",
        "pending",
        space.interactive,
        tracked,
        this.#retry,
      );
      await waitForPendingVisible(space.interactive, fact, this.#retry);
      pending.push(fact);
    }
    return pending;
  }

  async #attemptSpace(
    endpoint: string,
    space: InstalledRuntimeSpace,
  ): Promise<AttemptSpace> {
    const minerKey = space.credentialKeys.sessionMiner;
    const interactive = await this.#client(
      endpoint,
      space.credentialKeys.interactive,
    );
    const sessionMiner =
      minerKey === undefined
        ? undefined
        : await this.#client(endpoint, minerKey);
    return {
      key: space.key,
      interactive,
      ...(sessionMiner === undefined ? {} : { sessionMiner }),
    };
  }

  async #withCleanup(
    tracked: readonly TrackedFact[],
    operation: () => Promise<void>,
  ): Promise<void> {
    let failed = false;
    let failure: unknown;
    try {
      await operation();
    } catch (error) {
      failed = true;
      failure = error;
    }
    try {
      await cleanupTrackedFacts(tracked, this.#retry);
    } catch {
      throw new IsolationCleanupError();
    }
    if (failed) throw failure;
  }

  async #retryBlackBoxAttempt(operation: () => Promise<void>): Promise<void> {
    const deadline = this.#retry.now() + this.#retry.convergenceTimeoutMs;
    let delay = this.#retry.initialDelayMs;
    for (let attempt = 1; attempt <= this.#retry.attemptLimit; attempt += 1) {
      try {
        await operation();
        return;
      } catch (error) {
        if (error instanceof IsolationCleanupError)
          throw cliError("isolation-failed");
        const remaining = deadline - this.#retry.now();
        if (attempt === this.#retry.attemptLimit || remaining <= 0)
          throw cliError("isolation-failed");
        try {
          await this.#retry.sleep(Math.min(delay, remaining));
        } catch {
          throw cliError("isolation-failed");
        }
        delay = Math.min(delay * 2, this.#retry.maximumDelayMs);
      }
    }
    throw cliError("isolation-failed");
  }

  async #client(
    endpoint: string,
    credentialKey: string,
  ): Promise<DeadlineClient> {
    const credentialProvider: SecretCredentialHeaderProvider = {
      authorize: async (headers) => {
        const bytes = await this.credentials.get(credentialKey);
        try {
          const credential = parseCredential(bytes);
          headers.set("CF-Access-Client-ID", credential.clientId);
          headers.set("CF-Access-Client-Secret", credential.clientSecret);
        } finally {
          bytes.fill(0);
        }
      },
    };
    const deadline = this.#retry.now() + this.#retry.endpointTimeoutMs;
    let delay = this.#retry.initialDelayMs;
    while (true) {
      assertTimeRemaining(this.#retry, deadline);
      // A failed initialized notification permanently loses the transport
      // session. Every retry therefore uses a fresh client and fresh session.
      const client = new DeadlineRemoteClient({
        endpoint,
        fetch: this.fetch,
        credentials: credentialProvider,
        retry: this.#retry,
      });
      if (await initializeAndProbe(client, deadline, this.#retry))
        return client;
      const remaining = deadline - this.#retry.now();
      if (remaining <= 0) break;
      const wait = Math.min(delay, remaining);
      await this.#retry.sleep(wait);
      delay = Math.min(delay * 2, this.#retry.maximumDelayMs);
    }
    throw cliError("isolation-failed");
  }
}

async function initializeAndProbe(
  client: DeadlineClient,
  deadline: number,
  retry: RetryPolicy,
): Promise<boolean> {
  assertTimeRemaining(retry, deadline);
  const initializeId = randomBytes(12).toString("hex");
  const initialized = await client.forward(
    {
      jsonrpc: "2.0",
      id: initializeId,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "memory-cortex-installer", version: "1" },
      },
    },
    deadline,
  );
  if (!successfulResult(initialized, initializeId)) return false;
  await client.forward(
    {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    },
    deadline,
  );
  return listReadyTools(client, deadline, retry);
}

async function listReadyTools(
  client: DeadlineClient,
  deadline: number,
  retry: RetryPolicy,
): Promise<boolean> {
  const names = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 16; page += 1) {
    assertTimeRemaining(retry, deadline);
    const listId = randomBytes(12).toString("hex");
    const listed = await client.forward(
      {
        jsonrpc: "2.0",
        id: listId,
        method: "tools/list",
        params: cursor === undefined ? {} : { cursor },
      },
      deadline,
    );
    const response = successfulResult(listed, listId);
    if (response === null || !record(response["result"])) return false;
    const tools = response["result"]["tools"];
    if (!Array.isArray(tools)) return false;
    for (const tool of tools) {
      if (record(tool) && typeof tool["name"] === "string")
        names.add(tool["name"]);
    }
    if ([...REQUIRED_TOOLS].every((tool) => names.has(tool))) return true;
    const next = response["result"]["nextCursor"];
    if (
      typeof next !== "string" ||
      next.length === 0 ||
      next.length > 1_024 ||
      cursors.has(next)
    )
      return false;
    cursors.add(next);
    cursor = next;
  }
  return false;
}

async function assertForeignHidden(
  client: DeadlineClient,
  foreign: {
    readonly factId: string;
    readonly documentId: string;
    readonly marker: string;
  },
  retry: RetryPolicy,
): Promise<void> {
  const deadline = deadlineFromNow(retry, retry.endpointTimeoutMs);
  await indistinguishable(
    client,
    "memory.get",
    { factId: foreign.factId },
    { factId: absentFactId() },
    deadline,
    retry,
  );
  await indistinguishable(
    client,
    "memory.provenance",
    { factId: foreign.factId },
    { factId: absentFactId() },
    deadline,
    retry,
  );
  await indistinguishable(
    client,
    "memory.promote",
    { factId: foreign.factId },
    { factId: absentFactId() },
    deadline,
    retry,
  );
  await indistinguishable(
    client,
    "search.open",
    { documentId: foreign.documentId },
    { documentId: absentFactId() },
    deadline,
    retry,
  );
  for (const tool of ["memory.search", "search.search", "search.similar"]) {
    assertTimeRemaining(retry, deadline);
    const outcome = await call(
      client,
      tool,
      {
        query: foreign.marker,
        limit: 100,
      },
      deadline,
    );
    assertNoForeign(outcome, foreign);
  }
}

function absentFactId(): string {
  return `fact:${randomBytes(32).toString("hex")}:1`;
}

function assertNoForeign(
  value: unknown,
  foreign: {
    readonly factId: string;
    readonly documentId?: string | undefined;
    readonly marker: string;
  },
): void {
  const serialized = JSON.stringify(value);
  if (
    serialized.includes(foreign.factId) ||
    (foreign.documentId !== undefined &&
      serialized.includes(foreign.documentId)) ||
    serialized.includes(foreign.marker)
  ) {
    throw cliError("isolation-failed");
  }
}

async function createTrackedFact(
  client: DeadlineClient,
  ownerKey: string,
  marker: string,
  entityId: string,
  path: string,
  recoverySurface: RememberRecoverySurface,
  recoveryClient: DeadlineClient,
  tracked: TrackedFact[],
  retry: RetryPolicy,
): Promise<TrackedFact> {
  const deadline = deadlineFromNow(retry, retry.endpointTimeoutMs);
  let factId: string;
  try {
    const written = await call(
      client,
      "memory.remember",
      {
        entityId,
        path,
        attribute: "value",
        content: marker,
      },
      deadline,
      true,
    );
    const data = written["data"];
    if (record(data) && data["status"] === "rejected")
      throw cliError("isolation-failed");
    try {
      factId = firstString(written, "data", "generatedResourceIds", 0);
    } catch {
      throw new AmbiguousToolCallError();
    }
  } catch (error) {
    if (!(error instanceof AmbiguousToolCallError)) throw error;
    try {
      factId = await recoverRememberedFact(
        recoveryClient,
        marker,
        entityId,
        path,
        recoverySurface,
        retry,
      );
    } catch {
      throw new IsolationCleanupError();
    }
  }
  const fact: TrackedFact = {
    client,
    readClient: recoveryClient,
    factId,
    marker,
    entityId,
    ownerKey,
    documentId: undefined,
  };
  // Record ownership before any eventually-consistent read so every known
  // successful mutation participates in verified cleanup.
  tracked.push(fact);
  return fact;
}

async function recoverRememberedFact(
  client: DeadlineClient,
  marker: string,
  entityId: string,
  path: string,
  surface: RememberRecoverySurface,
  retry: RetryPolicy,
): Promise<string> {
  const deadline = deadlineFromNow(retry, retry.projectionTimeoutMs);
  let delay = retry.initialDelayMs;
  while (true) {
    assertTimeRemaining(retry, deadline);
    const factId =
      surface === "exact"
        ? await recoverExactFactId(
            client,
            marker,
            entityId,
            path,
            deadline,
            retry,
          )
        : await recoverPendingFactId(
            client,
            marker,
            entityId,
            path,
            deadline,
            retry,
          );
    if (factId !== null) return factId;
    const remaining = deadline - retry.now();
    if (remaining <= 0) break;
    await retry.sleep(Math.min(delay, remaining));
    delay = Math.min(delay * 2, retry.maximumDelayMs);
  }
  // An ambiguous mutation that cannot be identified must not be retried with a
  // new canary because the first write may still exist with an unknown factId.
  throw new IsolationCleanupError();
}

async function recoverExactFactId(
  client: DeadlineClient,
  marker: string,
  entityId: string,
  path: string,
  deadline: number,
  retry: RetryPolicy,
): Promise<string | null> {
  const searched = await call(
    client,
    "search.search",
    {
      query: marker,
      limit: 10,
      filters: {
        entityIds: [entityId],
        authorities: ["interactive"],
        metadata: {
          entityId,
          path,
          attribute: "value",
          authority: "interactive",
        },
      },
    },
    deadline,
  );
  const data = searched["data"];
  if (!record(data) || !Array.isArray(data["exact"]))
    throw new IsolationCleanupError();
  const candidates = new Set<string>();
  for (const hit of data["exact"].slice(0, 10)) {
    if (!record(hit) || !record(hit["document"])) continue;
    const document = hit["document"];
    if (
      typeof document["documentId"] === "string" &&
      document["entityId"] === entityId &&
      document["excerpt"] === marker &&
      recoveryMetadataMatches(document["metadata"], entityId, path)
    ) {
      candidates.add(document["documentId"]);
    }
  }
  const recovered = new Set<string>();
  for (const documentId of candidates) {
    assertTimeRemaining(retry, deadline);
    const opened = await call(client, "search.open", { documentId }, deadline);
    if (openedRecoveryMatches(opened, documentId, marker, entityId, path))
      recovered.add(documentId);
  }
  if (recovered.size > 1) throw new IsolationCleanupError();
  return recovered.values().next().value ?? null;
}

async function recoverPendingFactId(
  client: DeadlineClient,
  marker: string,
  entityId: string,
  path: string,
  deadline: number,
  retry: RetryPolicy,
): Promise<string | null> {
  const cursors = new Set<string>();
  const recovered = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 100; page += 1) {
    assertTimeRemaining(retry, deadline);
    const outcome = await call(
      client,
      "memory.pending",
      {
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      },
      deadline,
    );
    const data = outcome["data"];
    if (!record(data) || !Array.isArray(data["facts"]))
      throw new IsolationCleanupError();
    for (const candidate of data["facts"]) {
      if (!record(candidate) || !record(candidate["value"])) continue;
      const value = candidate["value"];
      if (
        typeof candidate["factId"] === "string" &&
        candidate["entityId"] === entityId &&
        candidate["path"] === path &&
        candidate["attribute"] === "value" &&
        candidate["authority"] === "session-miner" &&
        candidate["tombstone"] !== true &&
        value["type"] === "string" &&
        value["value"] === marker
      ) {
        recovered.add(candidate["factId"]);
      }
    }
    if (recovered.size > 1) throw new IsolationCleanupError();
    const next = data["nextCursor"];
    if (next === undefined) return recovered.values().next().value ?? null;
    if (
      typeof next !== "string" ||
      next.length === 0 ||
      next.length > 1_024 ||
      cursors.has(next)
    ) {
      throw new IsolationCleanupError();
    }
    cursors.add(next);
    cursor = next;
  }
  throw new IsolationCleanupError();
}

function openedRecoveryMatches(
  outcome: Readonly<Record<string, unknown>>,
  documentId: string,
  marker: string,
  entityId: string,
  path: string,
): boolean {
  const data = outcome["data"];
  if (!record(data) || !record(data["document"])) return false;
  const document = data["document"];
  return (
    document["documentId"] === documentId &&
    document["entityId"] === entityId &&
    document["excerpt"] === marker &&
    recoveryMetadataMatches(document["metadata"], entityId, path)
  );
}

function recoveryMetadataMatches(
  value: unknown,
  entityId: string,
  path: string,
): boolean {
  return (
    record(value) &&
    value["entityId"] === entityId &&
    value["path"] === path &&
    value["attribute"] === "value" &&
    value["authority"] === "interactive"
  );
}

async function cleanupTrackedFacts(
  tracked: readonly TrackedFact[],
  retry: RetryPolicy,
): Promise<void> {
  const outcomes = await Promise.allSettled(
    tracked.map((fact) => retractTrackedFact(fact, retry)),
  );
  if (outcomes.some(({ status }) => status === "rejected"))
    throw new IsolationCleanupError();
}

async function retractTrackedFact(
  fact: TrackedFact,
  retry: RetryPolicy,
): Promise<void> {
  let delay = retry.initialDelayMs;
  let targetKnownNonCurrent = false;
  for (let attempt = 1; attempt <= retry.cleanupAttemptLimit; attempt += 1) {
    try {
      const outcome = await call(
        fact.client,
        "memory.retract",
        {
          factId: fact.factId,
          reason: "installer-isolation-smoke-complete",
        },
        deadlineFromNow(retry, retry.endpointTimeoutMs),
      );
      const data = outcome["data"];
      if (
        record(data) &&
        (data["status"] === "applied" || data["status"] === "idempotent-replay")
      ) {
        return;
      }
      if (
        record(data) &&
        data["status"] === "rejected" &&
        record(data["error"]) &&
        (data["error"]["code"] === "conflict" ||
          data["error"]["code"] === "not_found")
      ) {
        targetKnownNonCurrent = true;
      }
    } catch {
      // Cleanup owns a bounded retry budget and never leaks provider details.
    }
    if (
      await trackedFactRetired(
        fact,
        targetKnownNonCurrent,
        deadlineFromNow(retry, retry.endpointTimeoutMs),
      )
    ) {
      return;
    }
    if (attempt === retry.cleanupAttemptLimit) break;
    await retry.sleep(delay);
    delay = Math.min(delay * 2, retry.maximumDelayMs);
  }
  if (
    targetKnownNonCurrent &&
    (await waitForTrackedFactRetired(
      fact,
      retry,
      deadlineFromNow(retry, retry.projectionTimeoutMs),
    ))
  ) {
    return;
  }
  throw new IsolationCleanupError();
}

async function waitForTrackedFactRetired(
  fact: TrackedFact,
  retry: RetryPolicy,
  deadline: number,
): Promise<boolean> {
  let delay = retry.initialDelayMs;
  while (retry.now() < deadline) {
    if (await trackedFactRetired(fact, true, deadline)) return true;
    const remaining = deadline - retry.now();
    if (remaining <= 0) return false;
    await retry.sleep(Math.min(delay, remaining));
    delay = Math.min(delay * 2, retry.maximumDelayMs);
  }
  return false;
}

async function trackedFactRetired(
  fact: TrackedFact,
  targetKnownNonCurrent: boolean,
  deadline: number,
): Promise<boolean> {
  try {
    const [memory, opened] = await Promise.all([
      call(fact.readClient, "memory.get", { factId: fact.factId }, deadline),
      call(
        fact.readClient,
        "search.open",
        { documentId: fact.factId },
        deadline,
      ),
    ]);
    return (
      trackedLedgerFactIsInactive(memory, fact, targetKnownNonCurrent) &&
      trackedSearchDocumentIsRetired(opened)
    );
  } catch {
    return false;
  }
}

function trackedLedgerFactIsInactive(
  outcome: Readonly<Record<string, unknown>>,
  target: TrackedFact,
  targetKnownNonCurrent: boolean,
): boolean {
  const data = outcome["data"];
  if (!record(data)) return false;
  const selected = data["fact"];
  if (selected === null) return true;
  if (
    !record(selected) ||
    selected["factId"] !== target.factId ||
    selected["entityId"] !== target.entityId
  ) {
    return false;
  }
  if (selected["tombstone"] === true && selected["value"] === null) return true;
  if (!targetKnownNonCurrent || !record(selected["value"])) return false;
  return (
    selected["value"]["type"] === "string" &&
    selected["value"]["value"] === target.marker
  );
}

function trackedSearchDocumentIsRetired(
  outcome: Readonly<Record<string, unknown>>,
): boolean {
  const data = outcome["data"];
  return record(data) && data["document"] === null;
}

async function waitForPendingVisible(
  client: DeadlineClient,
  fact: TrackedFact,
  retry: RetryPolicy,
): Promise<void> {
  const deadline = retry.now() + retry.projectionTimeoutMs;
  let delay = retry.initialDelayMs;
  while (true) {
    assertTimeRemaining(retry, deadline);
    if ((await scanPending(client, deadline, retry, fact)).found) return;
    const remaining = deadline - retry.now();
    if (remaining <= 0) break;
    const wait = Math.min(delay, remaining);
    await retry.sleep(wait);
    delay = Math.min(delay * 2, retry.maximumDelayMs);
  }
  throw cliError("isolation-failed");
}

async function assertPendingHidden(
  client: DeadlineClient,
  foreign: TrackedFact,
  retry: RetryPolicy,
): Promise<void> {
  const deadline = deadlineFromNow(retry, retry.endpointTimeoutMs);
  if ((await scanPending(client, deadline, retry, foreign)).found)
    throw cliError("isolation-failed");
}

async function scanPending(
  client: DeadlineClient,
  deadline: number,
  retry: RetryPolicy,
  target?: TrackedFact,
): Promise<{ readonly count: number; readonly found: boolean }> {
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let count = 0;
  for (let page = 0; page < 100; page += 1) {
    assertTimeRemaining(retry, deadline);
    const outcome = await call(
      client,
      "memory.pending",
      {
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      },
      deadline,
    );
    const data = outcome["data"];
    if (!record(data) || !Array.isArray(data["facts"]))
      throw cliError("isolation-failed");
    const facts = data["facts"];
    count += facts.length;
    if (target !== undefined) {
      const serialized = JSON.stringify(facts);
      if (
        serialized.includes(target.factId) ||
        serialized.includes(target.marker)
      ) {
        return { count, found: true };
      }
    }
    const next = data["nextCursor"];
    if (next === undefined) return { count, found: false };
    if (
      typeof next !== "string" ||
      next.length === 0 ||
      next.length > 1_024 ||
      cursors.has(next)
    ) {
      throw cliError("isolation-failed");
    }
    cursors.add(next);
    cursor = next;
  }
  throw cliError("isolation-failed");
}

async function indexedDocumentId(
  client: DeadlineClient,
  marker: string,
  factId: string,
  retry: RetryPolicy,
): Promise<string> {
  const deadline = retry.now() + retry.projectionTimeoutMs;
  let delay = retry.initialDelayMs;
  while (true) {
    assertTimeRemaining(retry, deadline);
    // Cloud fact projections deliberately use factId as documentId. Probe it
    // first so isolation never depends on an eventually-consistent discovery
    // result when the deterministic ID is supported.
    const direct = await call(
      client,
      "search.open",
      { documentId: factId },
      deadline,
    );
    if (projectionMatches(direct, marker, factId)) return factId;

    const searched = await call(
      client,
      "search.search",
      {
        query: marker,
        limit: 10,
      },
      deadline,
    );
    for (const documentId of collectStrings(searched, "documentId").slice(
      0,
      10,
    )) {
      assertTimeRemaining(retry, deadline);
      const opened = await call(
        client,
        "search.open",
        { documentId },
        deadline,
      );
      if (projectionMatches(opened, marker, documentId)) return documentId;
    }

    const remaining = deadline - retry.now();
    if (remaining <= 0) break;
    const wait = Math.min(delay, remaining);
    await retry.sleep(wait);
    delay = Math.min(delay * 2, retry.maximumDelayMs);
  }
  throw cliError("isolation-failed");
}

async function waitForSemanticVisible(
  client: DeadlineClient,
  fact: TrackedFact,
  retry: RetryPolicy,
): Promise<void> {
  const deadline = retry.now() + retry.semanticTimeoutMs;
  let delay = retry.initialDelayMs;
  while (true) {
    assertTimeRemaining(retry, deadline);
    const outcome = await call(
      client,
      "search.similar",
      {
        query: fact.marker,
        limit: 10,
        filters: { metadata: { entityId: fact.entityId } },
      },
      deadline,
    );
    if (semanticProjectionMatches(outcome, fact)) return;

    const remaining = deadline - retry.now();
    if (remaining <= 0) break;
    const wait = Math.min(delay, remaining);
    await retry.sleep(wait);
    delay = Math.min(delay * 2, retry.maximumDelayMs);
  }
  throw cliError("isolation-failed");
}

function semanticProjectionMatches(
  outcome: Readonly<Record<string, unknown>>,
  fact: TrackedFact,
): boolean {
  const data = outcome["data"];
  if (!record(data) || !Array.isArray(data["semantic"])) return false;
  return data["semantic"].some((candidate) => {
    if (!record(candidate) || !record(candidate["document"])) return false;
    const document = candidate["document"];
    return (
      document["documentId"] === fact.factId &&
      document["entityId"] === fact.entityId &&
      document["excerpt"] === fact.marker
    );
  });
}

function projectionMatches(
  outcome: Readonly<Record<string, unknown>>,
  marker: string,
  documentId: string,
): boolean {
  const serialized = JSON.stringify(outcome);
  return serialized.includes(marker) && serialized.includes(documentId);
}

async function indistinguishable(
  client: DeadlineClient,
  tool: string,
  foreign: Readonly<Record<string, unknown>>,
  absent: Readonly<Record<string, unknown>>,
  deadline: number,
  retry: RetryPolicy,
): Promise<void> {
  assertTimeRemaining(retry, deadline);
  const [foreignOutcome, absentOutcome] = await Promise.all([
    call(client, tool, foreign, deadline),
    call(client, tool, absent, deadline),
  ]);
  if (signature(foreignOutcome) !== signature(absentOutcome))
    throw cliError("isolation-failed");
}

async function call(
  client: DeadlineClient,
  tool: string,
  args: Readonly<Record<string, unknown>>,
  deadline: number,
  ambiguousForwardFailure = false,
): Promise<Record<string, unknown>> {
  const id = randomBytes(12).toString("hex");
  let messages: readonly unknown[];
  try {
    messages = await client.forward(
      {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: tool, arguments: args },
      },
      deadline,
    );
  } catch (error) {
    if (ambiguousForwardFailure) throw new AmbiguousToolCallError();
    throw error;
  }
  const response = messages.find(
    (message) => record(message) && message["id"] === id,
  );
  if (!record(response) || isRpcError(response) || !record(response["result"]))
    throw new AmbiguousToolCallError();
  const outcome = response["result"]["structuredContent"];
  if (!record(outcome) || outcome["tool"] !== tool)
    throw new AmbiguousToolCallError();
  if (outcome["ok"] !== true) throw cliError("isolation-failed");
  return outcome;
}

function successfulResult(
  messages: readonly unknown[],
  id: string,
): Record<string, unknown> | null {
  const response = messages.find(
    (message) => record(message) && message["id"] === id,
  );
  return record(response) && !isRpcError(response) && record(response["result"])
    ? response
    : null;
}

function signature(outcome: Record<string, unknown>): string {
  const normalized = { ...outcome };
  delete normalized["tool"];
  return JSON.stringify(normalized);
}

function firstString(
  value: unknown,
  ...path: readonly (number | string)[]
): string {
  let current = value;
  for (const part of path) {
    if (typeof part === "number") {
      if (!Array.isArray(current)) throw cliError("isolation-failed");
      current = current[part];
    } else {
      if (!record(current)) throw cliError("isolation-failed");
      current = current[part];
    }
  }
  if (typeof current !== "string" || current.length === 0)
    throw cliError("isolation-failed");
  return current;
}

function collectStrings(value: unknown, key: string): string[] {
  const found: string[] = [];
  const visit = (candidate: unknown): void => {
    if (Array.isArray(candidate)) {
      candidate.forEach(visit);
      return;
    }
    if (!record(candidate)) return;
    for (const [nestedKey, nested] of Object.entries(candidate)) {
      if (nestedKey === key && typeof nested === "string") found.push(nested);
      else visit(nested);
    }
  };
  visit(value);
  return [...new Set(found)];
}

function parseCredential(bytes: Uint8Array): {
  readonly clientId: string;
  readonly clientSecret: string;
} {
  const value = JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(bytes),
  ) as unknown;
  if (
    !record(value) ||
    typeof value["clientId"] !== "string" ||
    typeof value["clientSecret"] !== "string" ||
    value["clientId"].length < 8 ||
    value["clientSecret"].length < 8
  )
    throw cliError("isolation-failed");
  return { clientId: value["clientId"], clientSecret: value["clientSecret"] };
}

function retryPolicy(options: RemoteIsolationSmokeRetryOptions): RetryPolicy {
  const policy: RetryPolicy = {
    now: options.now ?? Date.now,
    sleep:
      options.sleep ??
      ((milliseconds) =>
        new Promise<void>((resolve) => setTimeout(resolve, milliseconds))),
    endpointTimeoutMs: options.endpointTimeoutMs ?? 60_000,
    projectionTimeoutMs: options.projectionTimeoutMs ?? 65_000,
    semanticTimeoutMs: options.semanticTimeoutMs ?? 180_000,
    initialDelayMs: options.initialDelayMs ?? 250,
    maximumDelayMs: options.maximumDelayMs ?? 5_000,
    convergenceTimeoutMs: options.convergenceTimeoutMs ?? 60_000,
    attemptLimit: options.attemptLimit ?? 64,
    cleanupAttemptLimit: options.cleanupAttemptLimit ?? 3,
    scheduleTimeout:
      options.scheduleTimeout ??
      ((callback, milliseconds) => setTimeout(callback, milliseconds)),
    cancelTimeout:
      options.cancelTimeout ??
      ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)),
  };
  if (
    !positiveInteger(policy.endpointTimeoutMs) ||
    !positiveInteger(policy.projectionTimeoutMs) ||
    !positiveInteger(policy.semanticTimeoutMs) ||
    !positiveInteger(policy.initialDelayMs) ||
    !positiveInteger(policy.maximumDelayMs) ||
    !positiveInteger(policy.convergenceTimeoutMs) ||
    !positiveInteger(policy.attemptLimit) ||
    !positiveInteger(policy.cleanupAttemptLimit) ||
    policy.initialDelayMs > policy.maximumDelayMs
  )
    throw new TypeError("Isolation smoke retry policy is invalid");
  return policy;
}

function deadlineFromNow(retry: RetryPolicy, duration: number): number {
  const deadline = retry.now() + duration;
  if (!Number.isSafeInteger(deadline)) throw cliError("isolation-failed");
  return deadline;
}

function remainingMilliseconds(retry: RetryPolicy, deadline: number): number {
  const remaining = Math.floor(deadline - retry.now());
  if (!Number.isSafeInteger(remaining) || remaining <= 0)
    throw cliError("isolation-failed");
  return remaining;
}

function assertTimeRemaining(retry: RetryPolicy, deadline: number): void {
  remainingMilliseconds(retry, deadline);
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isRpcError(value: unknown): boolean {
  return record(value) && record(value["error"]);
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
