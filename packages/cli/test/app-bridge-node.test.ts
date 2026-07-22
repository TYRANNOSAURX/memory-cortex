import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";

import type { Provenance } from "@memory-cortex/contracts";
import { getLoadablePath } from "sqlite-vec";
import { afterEach, describe, expect, it } from "vitest";

import {
  parseNativeAppBridgeArguments,
  runNativeAppBridgeNode,
} from "../src/app-bridge-node.js";
import type { InstalledLocalRuntimeConfig } from "../src/local-runtime-config.js";
import { composeConfiguredLocalRuntime } from "../src/local-runtime-node.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("native app bridge node", () => {
  it("accepts only the frozen versioned installed-runtime invocation", () => {
    expect(
      parseNativeAppBridgeArguments([
        "--protocol",
        "1",
        "--install-id",
        "native-app-test",
      ]),
    ).toEqual({ installId: "native-app-test" });
    expect(() =>
      parseNativeAppBridgeArguments([
        "--install-id",
        "native-app-test",
        "--protocol",
        "1",
      ]),
    ).toThrow(TypeError);
    expect(() =>
      parseNativeAppBridgeArguments([
        "--protocol",
        "2",
        "--install-id",
        "native-app-test",
      ]),
    ).toThrow(TypeError);
  });

  it("serves two isolated installed spaces over supervised NDJSON", async () => {
    const config = await fixtureConfig();
    await seed(config, "space-1", "entity:personal", "Personal memory");
    await seed(config, "space-2", "entity:studio", "Studio memory");
    const personalSession = "A".repeat(43);
    const studioSession = "B".repeat(43);
    const tokens = [personalSession, studioSession];
    const input = [
      request("hello", "hello", undefined, { supportedVersions: [1] }),
      request("open-personal", "spaces.open", undefined, {
        spaceHandle: "space-1",
      }),
      request("open-studio", "spaces.open", undefined, {
        spaceHandle: "space-2",
      }),
      request("list-personal", "memory.list", personalSession, { limit: 20 }),
      request("list-studio", "memory.list", studioSession, { limit: 20 }),
    ];
    const stdout = capture();
    const stderr = capture();

    await runNativeAppBridgeNode({
      config,
      input: Readable.from([
        `${input.map((frame) => JSON.stringify(frame)).join("\n")}\n`,
      ]),
      output: stdout.stream,
      error: stderr.stream,
      randomToken: () => tokens.shift() ?? "C".repeat(43),
    });

    const frames = stdout
      .text()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(frames).toHaveLength(5);
    expect(frames[0]?.["result"]).toMatchObject({
      protocol: "memory-cortex/native-app",
      protocolVersion: 1,
      spaces: [
        { spaceHandle: "space-1", displayName: "Personal" },
        { spaceHandle: "space-2", displayName: "Studio" },
      ],
    });
    expect(frames[1]?.["result"]).toEqual({
      spaceSession: personalSession,
      space: { displayName: "Personal" },
    });
    expect(JSON.stringify(frames[3]?.["result"])).toContain("Personal memory");
    expect(JSON.stringify(frames[3]?.["result"])).not.toContain(
      "Studio memory",
    );
    expect(JSON.stringify(frames[4]?.["result"])).toContain("Studio memory");
    expect(JSON.stringify(frames[4]?.["result"])).not.toContain(
      "Personal memory",
    );
    expect(stdout.text()).not.toContain("spc-v1:");
    expect(stderr.text()).toBe("");
  });

  it("persists installed mutations across bridge restarts and keeps hygiene actions truthful", async () => {
    const config = await fixtureConfig();
    const pendingFactId = await seed(
      config,
      "space-1",
      "entity:pending-restart",
      "Connector observation",
      "connector",
    );
    const correctionFactId = await seed(
      config,
      "space-1",
      "entity:correct-restart",
      "Original correction value",
    );
    const retractionFactId = await seed(
      config,
      "space-1",
      "entity:retract-restart",
      "Retract after restart",
    );
    const hygieneCommitFactId = await seed(
      config,
      "space-1",
      "entity:hygiene-commit",
      "Before hygiene commit",
    );
    const hygieneDismissFactId = await seed(
      config,
      "space-1",
      "entity:hygiene-dismiss",
      "Dismiss without mutation",
    );
    const mergeSourceFactId = await seed(
      config,
      "space-1",
      "entity:merge-source",
      "Exact duplicate",
    );
    const mergeTargetFactId = await seed(
      config,
      "space-1",
      "entity:merge-target",
      "Exact duplicate",
    );

    const first = await openRunningBridge(config, 0);
    const pending = responseResult(
      await first.call("pending", "review.pending", { limit: 20 }),
    );
    expect(
      (pending["candidates"] as Record<string, unknown>[]).map(
        (candidate) => candidate["factId"],
      ),
    ).toContain(pendingFactId);
    const promoted = responseResult(
      await first.call(
        "promote",
        "memory.promote",
        {
          factId: pendingFactId,
          expectedRevision: pending["headRevision"],
        },
        true,
      ),
    );
    expect(promoted).toMatchObject({
      operation: "promote",
      status: "applied",
      previousFactId: pendingFactId,
    });
    const promotedFactId = promoted["currentFactId"] as string;
    await first.close();

    const second = await openRunningBridge(config, 4);
    const afterPromotion = responseResult(
      await second.call("after-promote", "memory.detail", {
        factId: pendingFactId,
      }),
    );
    expect(afterPromotion).toMatchObject({
      selectedFactId: pendingFactId,
      currentFactId: promotedFactId,
      isCurrent: false,
      current: {
        authority: "interactive",
        provenanceKind: "promotion",
        status: "current",
      },
    });
    const correctionList = responseResult(
      await second.call("correction-list", "memory.list", {
        limit: 20,
        filters: { entityId: "entity:correct-restart" },
      }),
    );
    const corrected = responseResult(
      await second.call(
        "correct",
        "memory.correct",
        {
          factId: correctionFactId,
          expectedRevision: correctionList["headRevision"],
          value: { type: "string", value: "Corrected after restart" },
          confidence: 0.97,
        },
        true,
      ),
    );
    const correctedFactId = corrected["currentFactId"] as string;
    expect(corrected).toMatchObject({
      operation: "correct",
      status: "applied",
      previousFactId: correctionFactId,
    });
    await second.close();

    const third = await openRunningBridge(config, 8);
    const afterCorrection = responseResult(
      await third.call("after-correct", "memory.detail", {
        factId: correctionFactId,
      }),
    );
    expect(afterCorrection).toMatchObject({
      currentFactId: correctedFactId,
      current: {
        value: { type: "string", value: "Corrected after restart" },
        status: "current",
      },
    });
    const retractionList = responseResult(
      await third.call("retraction-list", "memory.list", {
        limit: 20,
        filters: { entityId: "entity:retract-restart" },
      }),
    );
    const retracted = responseResult(
      await third.call(
        "retract",
        "memory.retract",
        {
          factId: retractionFactId,
          expectedRevision: retractionList["headRevision"],
          reason: "No longer valid",
        },
        true,
      ),
    );
    const retractedFactId = retracted["currentFactId"] as string;
    expect(retracted).toMatchObject({
      operation: "retract",
      status: "applied",
      previousFactId: retractionFactId,
    });
    await third.close();

    const fourth = await openRunningBridge(config, 12);
    const persisted = responseResult(
      await fourth.call("persisted-list", "memory.list", {
        limit: 100,
        filters: { status: "all" },
      }),
    );
    const persistedMemories = persisted["memories"] as Record<
      string,
      unknown
    >[];
    expect(persistedMemories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          factId: promotedFactId,
          status: "current",
        }),
        expect.objectContaining({
          factId: correctedFactId,
          status: "current",
        }),
        expect.objectContaining({
          factId: retractedFactId,
          status: "retracted",
        }),
      ]),
    );
    const afterRetraction = responseResult(
      await fourth.call("after-retract", "memory.detail", {
        factId: retractionFactId,
      }),
    );
    expect(afterRetraction).toMatchObject({
      currentFactId: retractedFactId,
      isCurrent: false,
      current: { status: "retracted", value: null },
      historyComplete: true,
    });

    const correctionProposal = responseResult(
      await fourth.call("propose-correct", "hygiene.propose", {
        action: "correct",
        factId: hygieneCommitFactId,
        value: { type: "string", value: "After hygiene commit" },
      }),
    );
    const correctionPreview = responseResult(
      await fourth.call("preview-correct", "hygiene.preview", {
        proposalId: correctionProposal["proposalId"],
      }),
    );
    expect(correctionPreview).toMatchObject({
      stale: false,
      commitSupported: true,
      after: {
        kind: "correction",
        valuePreview: "After hygiene commit",
      },
    });
    const hygieneCommitted = responseResult(
      await fourth.call(
        "commit-correct",
        "hygiene.commit",
        {
          proposalId: correctionProposal["proposalId"],
          confirmationToken: correctionPreview["confirmationToken"],
        },
        true,
      ),
    );
    const hygieneCommittedFactId = hygieneCommitted["currentFactId"] as string;
    expect(hygieneCommitted).toMatchObject({
      operation: "correct",
      status: "applied",
    });

    const dismissedProposal = responseResult(
      await fourth.call("propose-dismiss", "hygiene.propose", {
        action: "retract",
        factId: hygieneDismissFactId,
        reason: "Local-only dismissal fixture",
      }),
    );
    const dismissedPreview = responseResult(
      await fourth.call("preview-dismiss", "hygiene.preview", {
        proposalId: dismissedProposal["proposalId"],
      }),
    );
    expect(dismissedPreview).toMatchObject({
      stale: false,
      commitSupported: true,
      after: { kind: "retraction" },
    });

    const mergeProposal = responseResult(
      await fourth.call("propose-merge", "hygiene.propose", {
        action: "merge",
        sourceFactId: mergeSourceFactId,
        targetFactId: mergeTargetFactId,
      }),
    );
    const mergePreview = responseResult(
      await fourth.call("preview-merge", "hygiene.preview", {
        proposalId: mergeProposal["proposalId"],
      }),
    );
    expect(mergePreview).toMatchObject({
      stale: false,
      commitSupported: false,
      commitBlockCode: "merge-requires-atomic-ledger-command",
      after: { kind: "merge", atomicLedgerCommandRequired: true },
    });
    const mergeCommit = await fourth.call("commit-merge", "hygiene.commit", {
      proposalId: mergeProposal["proposalId"],
      confirmationToken: mergePreview["confirmationToken"],
    });
    expect(responseErrorCode(mergeCommit)).toBe("operation_not_supported");
    await fourth.close();

    const fifth = await openRunningBridge(config, 20);
    const committedDetail = responseResult(
      await fifth.call("committed-detail", "memory.detail", {
        factId: hygieneCommitFactId,
      }),
    );
    expect(committedDetail).toMatchObject({
      currentFactId: hygieneCommittedFactId,
      current: {
        value: { type: "string", value: "After hygiene commit" },
      },
    });
    const dismissedDetail = responseResult(
      await fifth.call("dismissed-detail", "memory.detail", {
        factId: hygieneDismissFactId,
      }),
    );
    expect(dismissedDetail).toMatchObject({
      currentFactId: hygieneDismissFactId,
      isCurrent: true,
      current: {
        value: { type: "string", value: "Dismiss without mutation" },
        status: "current",
      },
    });
    const expiredProposal = await fifth.call(
      "expired-proposal",
      "hygiene.preview",
      { proposalId: dismissedProposal["proposalId"] },
    );
    expect(responseErrorCode(expiredProposal)).toBe("not_found");
    for (const factId of [mergeSourceFactId, mergeTargetFactId]) {
      expect(
        responseResult(
          await fifth.call(`merge-${factId}`, "memory.detail", { factId }),
        ),
      ).toMatchObject({ currentFactId: factId, isCurrent: true });
    }
    await fifth.close();
  }, 15_000);

  it("uses an explicit owned vector asset for semantic installed data", async () => {
    const base = await fixtureConfig();
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        readonly input?: readonly string[];
      };
      if (request.url !== "/v1/embeddings" || !Array.isArray(body.input)) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          data: body.input.map((_text, index) => ({
            index,
            embedding: [1, 0, 0],
          })),
        }),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new TypeError("Semantic test server address is unavailable");
      }
      const baseUrl = `http://127.0.0.1:${address.port}/v1/`;
      const config: InstalledLocalRuntimeConfig = {
        ...base,
        profile: "openai-compatible",
        spaces: [base.spaces[0]!],
        embedding: {
          provider: "openai-compatible",
          baseUrl,
          model: "fixture-embedding",
          dimensions: 3,
          generation: 0,
        },
        extraction: {
          provider: "openai-compatible",
          baseUrl,
          model: "fixture-extraction",
        },
      };
      const session = "S".repeat(43);
      const stdout = capture();
      const stderr = capture();
      const input = [
        request("hello", "hello", undefined, { supportedVersions: [1] }),
        request("open", "spaces.open", undefined, {
          spaceHandle: "space-1",
        }),
        request("summary", "system.summary", session, {}),
      ];

      await expect(
        runNativeAppBridgeNode({
          config,
          input: Readable.from([
            `${input.map((frame) => JSON.stringify(frame)).join("\n")}\n`,
          ]),
          output: stdout.stream,
          error: stderr.stream,
          randomToken: () => session,
        }),
      ).rejects.toThrow("vector asset");

      await runNativeAppBridgeNode({
        config,
        input: Readable.from([
          `${input.map((frame) => JSON.stringify(frame)).join("\n")}\n`,
        ]),
        output: stdout.stream,
        error: stderr.stream,
        vectorExtensionPath: getLoadablePath(),
        randomToken: () => session,
      });

      const frames = stdout
        .text()
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(frames).toHaveLength(3);
      expect(frames[0]?.["result"]).toMatchObject({
        profile: "openai-compatible",
      });
      expect(frames[2]?.["result"]).toMatchObject({
        runtime: { profile: "openai-compatible", semantic: true },
      });
      expect(stderr.text()).toBe("");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) =>
          error === undefined ? resolve() : reject(error),
        ),
      );
    }
  });
});

async function fixtureConfig(): Promise<InstalledLocalRuntimeConfig> {
  const parent = await realpath(
    await mkdtemp(join(tmpdir(), "memory-cortex-app-bridge-node-")),
  );
  roots.push(parent);
  const dataRoot = join(parent, "data");
  await mkdir(dataRoot, { mode: 0o700 });
  return {
    format: "memory-cortex/local-runtime-config",
    version: 1,
    installId: "native-app-test",
    profile: "exact-only",
    dataRoot,
    createdAt: "2031-03-04T05:06:07.000Z",
    spaces: [
      {
        key: "space-1",
        displayName: "Personal",
        spaceId: `spc-v1:${"a".repeat(64)}`,
      },
      {
        key: "space-2",
        displayName: "Studio",
        spaceId: `spc-v1:${"b".repeat(64)}`,
      },
    ],
    clients: [],
    transcriptRoots: [],
    folders: [],
  };
}

async function seed(
  config: InstalledLocalRuntimeConfig,
  spaceKey: string,
  entityId: string,
  content: string,
  role: "connector" | "interactive" = "interactive",
): Promise<string> {
  const configured = await composeConfiguredLocalRuntime(
    config,
    spaceKey,
    role,
  );
  try {
    const provenance: Provenance = {
      kind: role,
      sourceId: `fixture:${entityId}`,
      observedAt: "2031-03-04T05:06:07.000Z",
    };
    const result = await configured.runtime.ledger.assertFact(
      {
        entityId,
        path: "/decisions",
        attribute: "value",
        value: { type: "string", value: content },
        confidence: 1,
      },
      provenance,
    );
    expect(result.status).toBe("applied");
    if (result.status !== "applied") {
      throw new Error("Fixture fact was not applied");
    }
    const factId = result.generatedResourceIds[0];
    if (factId === undefined) {
      throw new Error("Fixture fact ID is unavailable");
    }
    return factId;
  } finally {
    await configured.close();
  }
}

interface RunningBridge {
  readonly session: string;
  call(
    id: string,
    method: string,
    params: Record<string, unknown>,
    expectChangeEvent?: boolean,
  ): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

async function openRunningBridge(
  config: InstalledLocalRuntimeConfig,
  tokenOffset: number,
): Promise<RunningBridge> {
  const input = new PassThrough();
  const output = frameCapture();
  const error = capture();
  let tokenIndex = tokenOffset;
  const done = runNativeAppBridgeNode({
    config,
    input,
    output: output.stream,
    error: error.stream,
    randomToken: () => {
      const character = String.fromCharCode(65 + (tokenIndex % 26));
      tokenIndex += 1;
      return character.repeat(43);
    },
  });
  let closed = false;
  let session = "";
  const send = async (
    id: string,
    method: string,
    spaceSession: string | undefined,
    params: Record<string, unknown>,
    expectChangeEvent = false,
  ): Promise<Record<string, unknown>> => {
    input.write(
      `${JSON.stringify(request(id, method, spaceSession, params))}\n`,
    );
    const response = await output.next();
    expect(response["id"]).toBe(id);
    if (expectChangeEvent) {
      const event = await output.next();
      expect(event).toMatchObject({
        version: 1,
        event: "memory.changed",
        spaceSession: session,
      });
    }
    return response;
  };
  try {
    responseResult(
      await send("hello", "hello", undefined, { supportedVersions: [1] }),
    );
    const opened = responseResult(
      await send("open", "spaces.open", undefined, {
        spaceHandle: "space-1",
      }),
    );
    session = opened["spaceSession"] as string;
  } catch (error) {
    input.end();
    await done;
    throw error;
  }
  return {
    session,
    call: (id, method, params, expectChangeEvent = false) =>
      send(id, method, session, params, expectChangeEvent),
    async close() {
      if (closed) return;
      closed = true;
      input.end();
      await done;
      expect(output.pending()).toBe(0);
      expect(error.text()).toBe("");
    },
  };
}

function frameCapture(): {
  readonly stream: Writable;
  next(): Promise<Record<string, unknown>>;
  pending(): number;
} {
  let buffered = "";
  const frames: Record<string, unknown>[] = [];
  const waiters: ((frame: Record<string, unknown>) => void)[] = [];
  const deliver = (frame: Record<string, unknown>): void => {
    const waiter = waiters.shift();
    if (waiter === undefined) frames.push(frame);
    else waiter(frame);
  };
  return {
    stream: new Writable({
      write(chunk, _encoding, callback) {
        buffered += chunk.toString();
        let newline = buffered.indexOf("\n");
        while (newline >= 0) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          if (line.length > 0) {
            deliver(JSON.parse(line) as Record<string, unknown>);
          }
          newline = buffered.indexOf("\n");
        }
        callback();
      },
    }),
    next: () => {
      const frame = frames.shift();
      return frame === undefined
        ? new Promise((resolve) => waiters.push(resolve))
        : Promise.resolve(frame);
    },
    pending: () =>
      frames.length + waiters.length + (buffered.length > 0 ? 1 : 0),
  };
}

function responseResult(
  response: Record<string, unknown>,
): Record<string, unknown> {
  if (!("result" in response)) {
    throw new Error(
      `Bridge request failed: ${String(
        (response["error"] as Record<string, unknown> | undefined)?.["code"],
      )}`,
    );
  }
  const result = response["result"];
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    throw new TypeError("Expected an object bridge result");
  }
  return result as Record<string, unknown>;
}

function responseErrorCode(response: Record<string, unknown>): string | null {
  const error = response["error"];
  return typeof error === "object" && error !== null && !Array.isArray(error)
    ? ((error as Record<string, unknown>)["code"] as string)
    : null;
}

function request(
  id: string,
  method: string,
  spaceSession: string | undefined,
  params: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id,
    version: 1,
    method,
    ...(spaceSession === undefined ? {} : { spaceSession }),
    params,
  };
}

function capture(): { readonly stream: Writable; text(): string } {
  let captured = "";
  return {
    stream: new Writable({
      write(chunk, _encoding, callback) {
        captured += chunk.toString();
        callback();
      },
    }),
    text: () => captured,
  };
}
