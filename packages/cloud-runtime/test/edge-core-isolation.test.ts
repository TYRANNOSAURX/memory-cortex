import { MCP_TOOLS, type McpToolDefinition } from "@memory-cortex/mcp";
import {
  accessCredentialKey,
  type AccessRole,
  type CloudflareAccessClaims,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type D1ResultLike,
  type D1Value,
} from "@memory-cortex/adapters-cloudflare";
import {
  LedgerCommandEnvelopeSchema,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
  type SpaceContext,
} from "@memory-cortex/contracts";
import { describe, expect, it } from "vitest";

import type { CoreWorkerEnvironment } from "../src/core-worker.js";
import {
  assertCoreWorkerEnvironment,
  createCoreWorker,
} from "../src/core-worker.js";
import {
  BACKUP_EXECUTE_PATH,
  CloudBackupRuntimeError,
  MAX_BACKUP_COMMAND_BYTES,
  type CloudBackupCommand,
} from "../src/backup-runtime.js";
import type { CloudRuntimeCompositionEnvironment } from "../src/compose.js";
import {
  CONNECTOR_LEDGER_PATH,
  MAX_CONNECTOR_LEDGER_REQUEST_BYTES,
} from "../src/connector-ledger.js";
import {
  assertPublicEdgeEnvironment,
  createPublicEdgeWorker,
  type CoreServiceBinding,
  type PublicEdgeEnvironment,
} from "../src/edge-worker.js";
import {
  TRUSTED_CONTEXT_HEADER,
  TRUSTED_INVOCATION_HEADER,
} from "../src/runtime-objects.js";
import { HOOK_EXECUTE_PATH } from "../src/hook-runtime.js";

const NOW = 20_000;
const keyringSecret = JSON.stringify({
  version: 1,
  keys: [{ id: "primary", key: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE" }],
});

interface ResolutionFixture {
  readonly subject: string;
  readonly subjectKey: string;
  readonly spaceId: string;
  readonly role?: AccessRole;
}

describe("public edge to internal core isolation", () => {
  it("routes every exposed content operation through the server-resolved space across randomized N spaces", async () => {
    const count = 16;
    const fixtures = await Promise.all(
      Array.from({ length: count }, async (_, index) => {
        const subject = `verified-access-subject-${index}`;
        return {
          subject,
          subjectKey: await accessCredentialKey({
            kind: "service-token",
            id: subject,
          }),
          spaceId: `spc-v1:${index.toString(16).padStart(64, "0")}`,
        };
      }),
    );
    const database = new RoutingD1(fixtures);
    const observations: SessionObservation[] = [];
    const coreEnvironment = coreEnv(database, observations);
    const core = createCoreWorker({ now: () => NOW });
    const edge = createPublicEdgeWorker({
      now: () => NOW,
      verifyAccess: async (assertion) => claims(assertion),
    });
    const edgeEnvironment = edgeEnv({
      fetch: (request) => core.fetch(request, coreEnvironment),
    });

    for (const index of seededPermutation(count)) {
      const fixture = fixtures[index];
      if (fixture === undefined) throw new Error("fixture missing");
      const malicious = fixtures[(index + 1) % fixtures.length];
      if (malicious === undefined) throw new Error("fixture missing");
      for (const tool of MCP_TOOLS) {
        const response = await edge.fetch(
          operationRequest(fixture.subject, tool, malicious.spaceId),
          edgeEnvironment,
        );
        expect(response.status).toBe(200);
        const result = (await response.json()) as SessionObservation;
        expect(result.tool).toBe(tool.name);
        expect(result.spaceId).toBe(fixture.spaceId);
        expect(result.spaceId).not.toBe(malicious.spaceId);
        expect(result.principalId).toBe(
          `access-v1:service-token:${fixture.subjectKey}`,
        );
        expect(result.authority).toBe("interactive");
        expect(result.capabilities).toEqual([
          "memory:promote",
          "memory:read",
          "memory:write",
        ]);
        expect(result.invocationId).toMatch(/^nonce-v1:[a-f0-9]{64}$/);
      }
    }
    expect(observations).toHaveLength(count * MCP_TOOLS.length);
    expect(new Set(observations.map(({ spaceId }) => spaceId)).size).toBe(
      count,
    );
  });

  it("rejects replay, body tampering, and exhausted per-space request budget", async () => {
    const subject = "replay-subject";
    const fixture = {
      subject,
      subjectKey: await accessCredentialKey({
        kind: "service-token",
        id: subject,
      }),
      spaceId: `spc-v1:${"a".repeat(64)}`,
    };
    const database = new RoutingD1([fixture]);
    let captured: Request | undefined;
    const edge = createPublicEdgeWorker({
      now: () => NOW,
      verifyAccess: async (assertion) => claims(assertion),
    });
    const capture: CoreServiceBinding = {
      async fetch(request) {
        captured = request.clone();
        return new Response("captured", { status: 202 });
      },
    };
    expect(
      (
        await edge.fetch(
          operationRequest(
            subject,
            MCP_TOOLS[0] as McpToolDefinition,
            "forged",
          ),
          edgeEnv(capture),
        )
      ).status,
    ).toBe(202);
    if (captured === undefined) throw new Error("internal request missing");
    const core = createCoreWorker({ now: () => NOW });
    const environment = coreEnv(database, []);
    expect((await core.fetch(captured.clone(), environment)).status).toBe(200);
    const replay = await core.fetch(captured.clone(), environment);
    expect(replay.status).toBe(401);
    await expect(replay.json()).resolves.toMatchObject({
      error: { data: { code: "internal-envelope-replayed" } },
    });

    const tamperedDatabase = new RoutingD1([fixture]);
    const tampered = new Request(captured.url, {
      method: "POST",
      headers: captured.headers,
      body: `${await captured.clone().text()} `,
    });
    expect(
      (await core.fetch(tampered, coreEnv(tamperedDatabase, []))).status,
    ).toBe(401);

    const budgetDenied = coreEnv(new RoutingD1([fixture]), [], false);
    expect((await core.fetch(captured.clone(), budgetDenied)).status).toBe(429);
  });

  it("proves the public edge has no data-plane, SecretStore, or DO binding", () => {
    expect(() =>
      assertPublicEdgeEnvironment(
        edgeEnv({ fetch: async () => new Response() }),
      ),
    ).not.toThrow();
    expect(() =>
      assertPublicEdgeEnvironment({
        ...edgeEnv({ fetch: async () => new Response() }),
        DB: {},
      }),
    ).toThrow("Runtime configuration is unavailable");
    expect(() =>
      assertPublicEdgeEnvironment({
        ...edgeEnv({ fetch: async () => new Response() }),
        SECRET_STORE: {},
      }),
    ).toThrow("Runtime configuration is unavailable");
    const edge = edgeEnv({ fetch: async () => new Response() });
    const { MEMORY_CORTEX_OWNERSHIP: _edgeOwnership, ...edgeWithoutMarker } =
      edge;
    void _edgeOwnership;
    expect(() => assertPublicEdgeEnvironment(edgeWithoutMarker)).toThrow(
      "Runtime configuration is unavailable",
    );
    const core = coreEnv(new RoutingD1([]), []);
    const { MEMORY_CORTEX_OWNERSHIP: _coreOwnership, ...coreWithoutMarker } =
      core;
    void _coreOwnership;
    expect(() => assertCoreWorkerEnvironment(coreWithoutMarker)).toThrow(
      "Runtime configuration is unavailable",
    );
  });

  it("reports only fixed edge failure stages and keeps internal failures fail-closed", async () => {
    const failures: { readonly reason: string; readonly stage: string }[] = [];
    const tool = MCP_TOOLS[0];
    if (tool === undefined) throw new Error("tool fixture missing");
    const authenticationFailure = createPublicEdgeWorker({
      reportFailure: (stage, reason) => {
        failures.push({ reason, stage });
      },
      verifyAccess: async () => {
        throw new Error("sensitive authentication detail");
      },
    });
    const denied = await authenticationFailure.fetch(
      operationRequest("diagnostic-subject", tool, "forged"),
      edgeEnv({ fetch: async () => new Response() }),
    );
    expect(denied.status).toBe(401);
    await expect(denied.json()).resolves.toMatchObject({
      error: { data: { code: "authentication_failed" } },
    });

    const coreFailure = createPublicEdgeWorker({
      reportFailure: (stage, reason) => {
        failures.push({ reason, stage });
      },
      verifyAccess: async (assertion) => claims(assertion),
    });
    const unavailable = await coreFailure.fetch(
      operationRequest("diagnostic-subject", tool, "forged"),
      edgeEnv({
        fetch: async () => {
          throw new Error("sensitive service-binding detail");
        },
      }),
    );
    expect(unavailable.status).toBe(503);
    await expect(unavailable.json()).resolves.toMatchObject({
      error: { data: { code: "runtime_unavailable" } },
    });
    expect(failures).toEqual([
      { reason: "unknown", stage: "access-verification" },
      { reason: "unknown", stage: "core-binding" },
    ]);
  });

  it("carries bounded hook input through the same authenticated envelope", async () => {
    const subject = "hook-client-id.access";
    const fixture = {
      subject,
      subjectKey: await accessCredentialKey({
        kind: "service-token",
        id: subject,
      }),
      spaceId: `spc-v1:${"d".repeat(64)}`,
    };
    let trustedContext: string | null = null;
    const environment: CoreWorkerEnvironment = {
      ...coreEnv(new RoutingD1([fixture]), []),
      HOOK_SESSION: {
        getByName: () => ({
          async fetch(request) {
            trustedContext = request.headers.get(TRUSTED_CONTEXT_HEADER);
            return Response.json({
              format: "memory-cortex/hook-result",
              version: 1,
              stdout: "",
            });
          },
        }),
      },
    };
    const core = createCoreWorker({ now: () => NOW });
    const edge = createPublicEdgeWorker({
      now: () => NOW,
      verifyAccess: async (assertion) => claims(assertion),
    });
    const hook = new Request(`https://edge.invalid${HOOK_EXECUTE_PATH}`, {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": subject,
        "content-type": "application/json",
        [TRUSTED_CONTEXT_HEADER]: "forged",
      },
      body: JSON.stringify({
        session_id: "session-one",
        transcript_path: "/local/transcript",
        cwd: "/local/workspace",
        hook_event_name: "SessionEnd",
        reason: "other",
      }),
    });
    const response = await edge.fetch(
      hook,
      edgeEnv({
        fetch: (request) => core.fetch(request, environment),
      }),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      format: "memory-cortex/hook-result",
      version: 1,
      stdout: "",
    });
    expect(decodeContext(String(trustedContext))).toMatchObject({
      spaceId: fixture.spaceId,
      principalId: `access-v1:service-token:${fixture.subjectKey}`,
    });

    const oversized = await edge.fetch(
      new Request(`https://edge.invalid${HOOK_EXECUTE_PATH}`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": subject,
          "content-type": "application/json",
        },
        body: JSON.stringify({ prompt: "x".repeat(2_097_152) }),
      }),
      edgeEnv({ fetch: (request) => core.fetch(request, environment) }),
    );
    expect(oversized.status).toBe(413);
  });

  it("routes bounded backup commands only through the resolved backup role in exact-only", async () => {
    const fixtures = await Promise.all(
      [
        ["backup-one", "7", "backup"],
        ["backup-two", "8", "backup"],
        ["interactive-backup", "9", "interactive"],
      ].map(async ([subject, suffix, role]) => ({
        subject: String(subject),
        subjectKey: await accessCredentialKey({
          kind: "service-token",
          id: String(subject),
        }),
        spaceId: `spc-v1:${String(suffix).repeat(64)}`,
        role: role as AccessRole,
      })),
    );
    const [first, second, interactive] = fixtures;
    if (
      first === undefined ||
      second === undefined ||
      interactive === undefined
    )
      throw new Error("backup fixture missing");
    const calls: { readonly space: SpaceContext; readonly input: unknown }[] =
      [];
    const core = createCoreWorker({
      now: () => NOW,
      executeBackup: async (_environment, space, input) => {
        if (
          space.authority !== "admin" ||
          !space.capabilities.has("backup:read") ||
          !space.capabilities.has("backup:write")
        )
          throw new CloudBackupRuntimeError("backup-forbidden", 403);
        calls.push({ space, input });
        return {
          format: "memory-cortex/backup-result",
          version: 1,
          action: "create",
          backupId: `backup-${space.spaceId.at(-1)}`,
          manifestObjectKey: "redacted",
          records: 1,
          storedBytes: 1,
          chainHead: null,
        };
      },
    });
    const environment = exactCoreEnv(new RoutingD1(fixtures), []);
    const edge = createPublicEdgeWorker({
      now: () => NOW,
      verifyAccess: async (assertion) => claims(assertion),
    });
    const publicEnvironment = edgeEnv({
      fetch: (request) => core.fetch(request, environment),
    });
    const command: CloudBackupCommand = {
      format: "memory-cortex/backup-command",
      version: 1,
      action: "create",
    };
    const firstResponse = await edge.fetch(
      backupRequest(first.subject, command, second.spaceId),
      publicEnvironment,
    );
    expect(firstResponse.status).toBe(200);
    expect(calls[0]?.space.spaceId).toBe(first.spaceId);
    expect(calls[0]?.space.spaceId).not.toBe(second.spaceId);
    expect(calls[0]?.space.authority).toBe("admin");
    expect([...(calls[0]?.space.capabilities ?? [])]).toEqual([
      "backup:read",
      "backup:write",
    ]);
    expect(calls[0]?.input).toEqual(command);

    const secondResponse = await edge.fetch(
      backupRequest(second.subject, command, first.spaceId),
      publicEnvironment,
    );
    expect(secondResponse.status).toBe(200);
    expect(calls[1]?.space.spaceId).toBe(second.spaceId);
    const denied = await edge.fetch(
      backupRequest(interactive.subject, command, first.spaceId),
      publicEnvironment,
    );
    expect(denied.status).toBe(403);
    await expect(denied.json()).resolves.toMatchObject({
      error: { data: { code: "backup-forbidden" } },
    });
    expect(calls).toHaveLength(2);

    const wrongContentType = await edge.fetch(
      new Request(`https://edge.invalid${BACKUP_EXECUTE_PATH}`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": first.subject,
          "content-type": "text/plain",
        },
        body: JSON.stringify(command),
      }),
      publicEnvironment,
    );
    expect(wrongContentType.status).toBe(400);
    const malformed = await edge.fetch(
      new Request(`https://edge.invalid${BACKUP_EXECUTE_PATH}`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": first.subject,
          "content-type": "application/json",
        },
        body: "{",
      }),
      publicEnvironment,
    );
    expect(malformed.status).toBe(400);
    const oversized = await edge.fetch(
      new Request(`https://edge.invalid${BACKUP_EXECUTE_PATH}`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": first.subject,
          "content-type": "application/json",
        },
        body: "x".repeat(MAX_BACKUP_COMMAND_BYTES + 1),
      }),
      publicEnvironment,
    );
    expect(oversized.status).toBe(413);
    for (const request of [
      new Request(`https://edge.invalid${BACKUP_EXECUTE_PATH}?space=x`, {
        method: "POST",
        headers: { "cf-access-jwt-assertion": first.subject },
      }),
      new Request(`https://edge.invalid${BACKUP_EXECUTE_PATH}/`, {
        method: "POST",
        headers: { "cf-access-jwt-assertion": first.subject },
      }),
      new Request(`https://edge.invalid${BACKUP_EXECUTE_PATH}`, {
        method: "GET",
        headers: { "cf-access-jwt-assertion": first.subject },
      }),
    ]) {
      expect((await edge.fetch(request, publicEnvironment)).status).toBe(404);
    }

    const canary = `api_key_${"s".repeat(32)}`;
    const strictEnvironment = exactCoreEnv(new RoutingD1(fixtures), []);
    const strictCore = createCoreWorker({ now: () => NOW });
    const secretBearing = await edge.fetch(
      new Request(`https://edge.invalid${BACKUP_EXECUTE_PATH}`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": first.subject,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ...command, secret: canary }),
      }),
      edgeEnv({
        fetch: (request) => strictCore.fetch(request, strictEnvironment),
      }),
    );
    expect(secretBearing.status).toBe(400);
    const secretText = await secretBearing.text();
    expect(secretText).toContain("backup-invalid");
    expect(secretText).not.toContain(canary);
  });

  it("authenticates and consumes a signed backup request exactly once with fixed failures", async () => {
    const subject = "backup-replay";
    const fixture: ResolutionFixture = {
      subject,
      subjectKey: await accessCredentialKey({
        kind: "service-token",
        id: subject,
      }),
      spaceId: `spc-v1:${"a".repeat(64)}`,
      role: "backup",
    };
    let captured: Request | undefined;
    const edge = createPublicEdgeWorker({
      now: () => NOW,
      verifyAccess: async (assertion) => claims(assertion),
    });
    const command: CloudBackupCommand = {
      format: "memory-cortex/backup-command",
      version: 1,
      action: "create",
    };
    expect(
      (
        await edge.fetch(
          backupRequest(subject, command, "forged"),
          edgeEnv({
            async fetch(request) {
              captured = request.clone();
              return new Response("captured", { status: 202 });
            },
          }),
        )
      ).status,
    ).toBe(202);
    if (captured === undefined) throw new Error("backup request missing");
    let executions = 0;
    const canary = `api_key_${"z".repeat(32)}`;
    const core = createCoreWorker({
      now: () => NOW,
      executeBackup: async () => {
        executions += 1;
        throw new CloudBackupRuntimeError("backup-operation-failed", 500);
      },
    });
    const environment = exactCoreEnv(new RoutingD1([fixture]), []);
    const first = await core.fetch(captured.clone(), environment);
    expect(first.status).toBe(500);
    const firstText = await first.text();
    expect(firstText).toContain("backup-operation-failed");
    expect(firstText).not.toContain(canary);
    const replay = await core.fetch(captured.clone(), environment);
    expect(replay.status).toBe(401);
    await expect(replay.json()).resolves.toMatchObject({
      error: { data: { code: "internal-envelope-replayed" } },
    });
    expect(executions).toBe(1);
  });

  it("routes the bounded connector ledger only through an ingest credential's D1-resolved space", async () => {
    const fixtures = await Promise.all(
      [
        ["connector-one", "1", "ingest"],
        ["connector-two", "2", "ingest"],
        ["interactive-one", "3", "interactive"],
        ["miner-one", "4", "session-miner"],
        ["admin-one", "5", "install-admin"],
      ].map(async ([subject, suffix, role]) => ({
        subject: String(subject),
        subjectKey: await accessCredentialKey({
          kind: "service-token",
          id: String(subject),
        }),
        spaceId: `spc-v1:${String(suffix).repeat(64)}`,
        role: role as AccessRole,
      })),
    );
    const [first, second] = fixtures;
    if (first === undefined || second === undefined)
      throw new Error("connector fixture missing");
    const writes: {
      readonly space: SpaceContext;
      readonly envelope: LedgerCommandEnvelope;
    }[] = [];
    const seen = new Set<string>();
    const compose = (
      _environment: CloudRuntimeCompositionEnvironment,
      target: SpaceContext,
    ) => ({
      writer: {
        async submit(space: SpaceContext, envelope: LedgerCommandEnvelope) {
          expect(space).toBe(target);
          writes.push({ space, envelope });
          const key = `${space.spaceId}:${envelope.idempotencyKey}`;
          const result = seen.has(key)
            ? ledgerReplay(envelope.commandId, space.spaceId)
            : ledgerApplied(envelope.commandId, space.spaceId);
          seen.add(key);
          return result;
        },
      },
    });
    const core = createCoreWorker({ now: () => NOW, compose });
    const environment = coreEnv(new RoutingD1(fixtures), []);
    const edge = createPublicEdgeWorker({
      now: () => NOW,
      verifyAccess: async (assertion) => claims(assertion),
    });
    const publicEnvironment = edgeEnv({
      fetch: (request) => core.fetch(request, environment),
    });
    const envelope = connectorLedgerEnvelope();

    const firstResponse = await edge.fetch(
      connectorLedgerRequest(first.subject, envelope, second.spaceId),
      publicEnvironment,
    );
    expect(firstResponse.status).toBe(200);
    await expect(firstResponse.json()).resolves.toEqual({
      format: "memory-cortex/connector-ledger-result",
      version: 1,
      result: ledgerApplied(envelope.commandId, first.spaceId),
    });
    expect(writes[0]?.space.spaceId).toBe(first.spaceId);
    expect(writes[0]?.space.spaceId).not.toBe(second.spaceId);
    expect(writes[0]?.space.authority).toBe("connector");
    expect([...(writes[0]?.space.capabilities ?? [])]).toEqual([
      "memory:write",
      "source:read",
      "source:manage",
    ]);
    expect(writes[0]?.envelope).toEqual(envelope);

    const secondResponse = await edge.fetch(
      connectorLedgerRequest(second.subject, envelope, first.spaceId),
      publicEnvironment,
    );
    await expect(secondResponse.json()).resolves.toEqual({
      format: "memory-cortex/connector-ledger-result",
      version: 1,
      result: ledgerApplied(envelope.commandId, second.spaceId),
    });
    const replayResponse = await edge.fetch(
      connectorLedgerRequest(first.subject, envelope, second.spaceId),
      publicEnvironment,
    );
    await expect(replayResponse.json()).resolves.toEqual({
      format: "memory-cortex/connector-ledger-result",
      version: 1,
      result: ledgerReplay(envelope.commandId, first.spaceId),
    });
    expect(seen.size).toBe(2);

    for (const forbidden of fixtures.slice(2)) {
      const response = await edge.fetch(
        connectorLedgerRequest(forbidden.subject, envelope, first.spaceId),
        publicEnvironment,
      );
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({
        error: { data: { code: "connector-ledger-forbidden" } },
      });
    }
    expect(writes).toHaveLength(3);
    const unbound = await edge.fetch(
      connectorLedgerRequest("unbound-connector", envelope, second.spaceId),
      publicEnvironment,
    );
    expect(unbound.status).toBe(401);
    await expect(unbound.json()).resolves.toMatchObject({
      error: { data: { code: "authorization_failed" } },
    });
    expect(writes).toHaveLength(3);

    const injected = {
      format: "memory-cortex/connector-ledger",
      version: 1,
      envelope,
      spaceId: second.spaceId,
    };
    const injectedResponse = await edge.fetch(
      connectorLedgerRequest(first.subject, injected, second.spaceId),
      publicEnvironment,
    );
    expect(injectedResponse.status).toBe(400);
    const canary = `api_key_${"q".repeat(32)}`;
    const secretResponse = await edge.fetch(
      connectorLedgerRequest(
        first.subject,
        connectorLedgerEnvelope(canary),
        second.spaceId,
      ),
      publicEnvironment,
    );
    expect(secretResponse.status).toBe(422);
    expect(await secretResponse.text()).not.toContain(canary);
    expect(writes).toHaveLength(3);

    const malformed = await edge.fetch(
      new Request(`https://edge.invalid${CONNECTOR_LEDGER_PATH}`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": first.subject,
          "content-type": "application/json",
        },
        body: "{",
      }),
      publicEnvironment,
    );
    expect(malformed.status).toBe(400);
    const wrongContentType = await edge.fetch(
      new Request(`https://edge.invalid${CONNECTOR_LEDGER_PATH}`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": first.subject,
          "content-type": "text/plain",
        },
        body: JSON.stringify(connectorLedgerRequestBody(envelope)),
      }),
      publicEnvironment,
    );
    expect(wrongContentType.status).toBe(400);
    const oversized = await edge.fetch(
      new Request(`https://edge.invalid${CONNECTOR_LEDGER_PATH}`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": first.subject,
          "content-type": "application/json",
        },
        body: "x".repeat(MAX_CONNECTOR_LEDGER_REQUEST_BYTES + 1),
      }),
      publicEnvironment,
    );
    expect(oversized.status).toBe(413);
    for (const url of [
      `https://edge.invalid${CONNECTOR_LEDGER_PATH}?space=${second.spaceId}`,
      `https://edge.invalid${CONNECTOR_LEDGER_PATH}/`,
    ]) {
      expect(
        (
          await edge.fetch(
            new Request(url, {
              method: "POST",
              headers: { "cf-access-jwt-assertion": first.subject },
            }),
            publicEnvironment,
          )
        ).status,
      ).toBe(404);
    }
    expect(
      (
        await edge.fetch(
          new Request(`https://edge.invalid${CONNECTOR_LEDGER_PATH}`, {
            method: "GET",
            headers: { "cf-access-jwt-assertion": first.subject },
          }),
          publicEnvironment,
        )
      ).status,
    ).toBe(404);
  });

  it("rejects a replayed signed connector-ledger request before a second write", async () => {
    const subject = "connector-replay";
    const fixture: ResolutionFixture = {
      subject,
      subjectKey: await accessCredentialKey({
        kind: "service-token",
        id: subject,
      }),
      spaceId: `spc-v1:${"6".repeat(64)}`,
      role: "ingest",
    };
    let captured: Request | undefined;
    const edge = createPublicEdgeWorker({
      now: () => NOW,
      verifyAccess: async (assertion) => claims(assertion),
    });
    const response = await edge.fetch(
      connectorLedgerRequest(subject, connectorLedgerEnvelope(), "forged"),
      edgeEnv({
        async fetch(request) {
          captured = request.clone();
          return new Response("captured", { status: 202 });
        },
      }),
    );
    expect(response.status).toBe(202);
    if (captured === undefined) throw new Error("internal request missing");
    let writes = 0;
    const core = createCoreWorker({
      now: () => NOW,
      compose: () => ({
        writer: {
          async submit(space, envelope) {
            writes += 1;
            return ledgerApplied(envelope.commandId, space.spaceId);
          },
        },
      }),
    });
    const environment = coreEnv(new RoutingD1([fixture]), []);
    expect((await core.fetch(captured.clone(), environment)).status).toBe(200);
    const replay = await core.fetch(captured.clone(), environment);
    expect(replay.status).toBe(401);
    await expect(replay.json()).resolves.toMatchObject({
      error: { data: { code: "internal-envelope-replayed" } },
    });
    expect(writes).toBe(1);
  });
});

interface SessionObservation {
  readonly tool: string;
  readonly spaceId: string;
  readonly principalId: string;
  readonly authority: string;
  readonly capabilities: readonly string[];
  readonly invocationId: string;
}

function coreEnv(
  database: RoutingD1,
  observations: SessionObservation[],
  budgetAllowed = true,
): CoreWorkerEnvironment {
  return {
    DB: database,
    VECTOR: {} as NonNullable<CoreWorkerEnvironment["VECTOR"]>,
    BACKUPS: {} as CoreWorkerEnvironment["BACKUPS"],
    AI: {} as NonNullable<CoreWorkerEnvironment["AI"]>,
    SPACE_WRITER: {} as CoreWorkerEnvironment["SPACE_WRITER"],
    SPACE_BUDGET: {
      getByName: () => ({
        consumeSerialized: async () =>
          JSON.stringify({
            format: "memory-cortex/budget/v1",
            allowed: budgetAllowed,
            remaining: budgetAllowed ? 99 : 0,
            retryAfterMs: budgetAllowed ? 0 : 1_000,
          }),
      }),
    },
    MCP_SESSION: {
      getByName: () => ({
        async fetch(request) {
          const trusted = decodeContext(
            requiredHeader(request.headers, TRUSTED_CONTEXT_HEADER),
          );
          const body = (await request.json()) as {
            readonly params?: { readonly name?: string };
          };
          const observation: SessionObservation = {
            tool: body.params?.name ?? "unknown",
            spaceId: String(trusted["spaceId"]),
            principalId: String(trusted["principalId"]),
            authority: String(trusted["authority"]),
            capabilities: Array.isArray(trusted["capabilities"])
              ? trusted["capabilities"].map(String)
              : [],
            invocationId: requiredHeader(
              request.headers,
              TRUSTED_INVOCATION_HEADER,
            ),
          };
          observations.push(observation);
          return Response.json(observation);
        },
      }),
    },
    HOOK_SESSION: {
      getByName: () => ({ fetch: async () => new Response("unused") }),
    },
    INTERNAL_ENVELOPE_KEY: keyringSecret,
    INTERNAL_ENVELOPE_ACTIVE_KEY_ID: "primary",
    ALLOWED_ORIGINS: "[]",
    REQUESTS_PER_MINUTE: "100",
    MUTATIONS_PER_DAY: "100",
    EMBEDDINGS_PER_DAY: "100",
    MEMORY_CORTEX_OWNERSHIP: "memory-cortex:synthetic",
    EMBEDDING_MODEL: "test-embedding",
    EMBEDDING_DIMENSIONS: "3",
    VECTOR_GENERATION: "1",
    EXTRACTION_MODEL: "test-extraction",
    RUNTIME_PROFILE: "cloud-native",
  };
}

function exactCoreEnv(
  database: RoutingD1,
  observations: SessionObservation[],
  budgetAllowed = true,
): CoreWorkerEnvironment {
  const {
    AI: _ai,
    VECTOR: _vector,
    EMBEDDING_MODEL: _embeddingModel,
    EMBEDDING_DIMENSIONS: _embeddingDimensions,
    VECTOR_GENERATION: _vectorGeneration,
    EXTRACTION_MODEL: _extractionModel,
    ...environment
  } = coreEnv(database, observations, budgetAllowed);
  void _ai;
  void _vector;
  void _embeddingModel;
  void _embeddingDimensions;
  void _vectorGeneration;
  void _extractionModel;
  return { ...environment, RUNTIME_PROFILE: "exact-only" };
}

function edgeEnv(core: CoreServiceBinding): PublicEdgeEnvironment {
  return {
    CORE: core,
    CF_ACCESS_ISSUER: "https://synthetic.cloudflareaccess.com",
    CF_ACCESS_AUDIENCE: "synthetic-audience",
    INTERNAL_ENVELOPE_KEY: keyringSecret,
    INTERNAL_ENVELOPE_ACTIVE_KEY_ID: "primary",
    MEMORY_CORTEX_OWNERSHIP: "memory-cortex:synthetic",
  };
}

function operationRequest(
  subject: string,
  tool: McpToolDefinition,
  injectedSpace: string,
): Request {
  return new Request("https://edge.invalid/mcp", {
    method: "POST",
    headers: {
      "cf-access-jwt-assertion": subject,
      "content-type": "application/json",
      [TRUSTED_CONTEXT_HEADER]: "caller-controlled",
      "x-memory-cortex-space-id": injectedSpace,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: tool.name,
        arguments: {
          factId: "shared-logical-id",
          documentId: "shared-logical-id",
          entityId: "shared-logical-id",
          spaceId: injectedSpace,
          authority: "admin",
          capabilities: ["operations:admin"],
        },
      },
    }),
  });
}

function connectorLedgerRequest(
  subject: string,
  input: unknown,
  injectedSpace: string,
): Request {
  const parsed = LedgerCommandEnvelopeSchema.safeParse(input);
  const body = parsed.success ? connectorLedgerRequestBody(parsed.data) : input;
  return new Request(`https://edge.invalid${CONNECTOR_LEDGER_PATH}`, {
    method: "POST",
    headers: {
      "cf-access-jwt-assertion": subject,
      "content-type": "application/json",
      [TRUSTED_CONTEXT_HEADER]: "caller-controlled",
      [TRUSTED_INVOCATION_HEADER]: "caller-controlled",
      "x-memory-cortex-authority": "admin",
      "x-memory-cortex-principal-id": "forged-principal",
      "x-memory-cortex-space-id": injectedSpace,
    },
    body: JSON.stringify(body),
  });
}

function backupRequest(
  subject: string,
  command: CloudBackupCommand,
  injectedSpace: string,
): Request {
  return new Request(`https://edge.invalid${BACKUP_EXECUTE_PATH}`, {
    method: "POST",
    headers: {
      "cf-access-jwt-assertion": subject,
      "content-type": "application/json",
      [TRUSTED_CONTEXT_HEADER]: "caller-controlled",
      [TRUSTED_INVOCATION_HEADER]: "caller-controlled",
      "x-memory-cortex-authority": "admin",
      "x-memory-cortex-space-id": injectedSpace,
    },
    body: JSON.stringify(command),
  });
}

function connectorLedgerRequestBody(envelope: LedgerCommandEnvelope): {
  readonly format: "memory-cortex/connector-ledger";
  readonly version: 1;
  readonly envelope: LedgerCommandEnvelope;
} {
  return {
    format: "memory-cortex/connector-ledger",
    version: 1,
    envelope,
  };
}

function connectorLedgerEnvelope(secret?: string): LedgerCommandEnvelope {
  const observedAt = "2030-01-01T00:00:00.000Z";
  const sourceHash = `sha256:${"a".repeat(64)}`;
  const revisionHash = `sha256:${"b".repeat(64)}`;
  const chunkHash = `sha256:${"c".repeat(64)}`;
  const checkpointHash = `sha256:${"d".repeat(64)}`;
  const chunkId = `chunk-sha256-${"e".repeat(57)}`;
  return LedgerCommandEnvelopeSchema.parse({
    protocolVersion: 1,
    commandId: "connector-command-one",
    idempotencyKey: "connector-idempotency-one",
    issuedAt: observedAt,
    command: {
      type: "ingest-source-page",
      connectorInstanceId: "connector-one",
      commit: {
        formatVersion: 1,
        changes: [
          {
            type: "upsert",
            manifest: {
              externalId: `source:${sourceHash}`,
              source: "synthetic",
              revision: `revision:${revisionHash}`,
              sourceTimestamp: observedAt,
              observedAt,
              contentHash: sourceHash,
              generation: 1,
              metadata:
                secret === undefined
                  ? { subject: "synthetic subject" }
                  : { authorization: secret },
              chunkIds: [chunkId],
            },
            chunks: [
              {
                chunkId,
                ordinal: 0,
                contentHash: chunkHash,
                storedText: "Sanitized source text.",
                embeddingText: "Synthetic context\n\nSanitized source text.",
                location: { kind: "prose", start: 0, endExclusive: 22 },
                metadata: {},
              },
            ],
          },
        ],
        candidateCheckpoint: {
          connectorId: "connector-one",
          cursor: {
            connectorId: "connector-one",
            position: { digest: checkpointHash },
            sequence: 1,
          },
          pageId: `page:${checkpointHash}`,
          eventCount: 1,
          observedAt,
        },
      },
    },
  });
}

function ledgerApplied(
  commandId: string,
  spaceId: string,
): LedgerCommandResult {
  return {
    protocolVersion: 1,
    status: "applied",
    commandId,
    revision: `revision-${spaceId.at(-1) ?? "x"}`,
    chainSequence: 1,
    chainHash: `sha256:${"c".repeat(64)}`,
    generatedResourceIds: ["source-manifest-one"],
  };
}

function ledgerReplay(commandId: string, spaceId: string): LedgerCommandResult {
  return {
    protocolVersion: 1,
    status: "idempotent-replay",
    commandId,
    revision: `revision-${spaceId.at(-1) ?? "x"}`,
  };
}

function claims(subject: string): CloudflareAccessClaims {
  return {
    iss: "https://synthetic.cloudflareaccess.com",
    aud: "synthetic-audience",
    sub: "",
    common_name: subject,
    type: "app",
    exp: 2_000_000_000,
    iat: 1_999_999_000,
    spaceId: "ignored",
    authority: "admin",
  };
}

function decodeContext(value: string): Readonly<Record<string, unknown>> {
  const base64 = `${value.replaceAll("-", "+").replaceAll("_", "/")}${"=".repeat((4 - (value.length % 4)) % 4)}`;
  return JSON.parse(atob(base64)) as Readonly<Record<string, unknown>>;
}

function requiredHeader(headers: Headers, name: string): string {
  const value = headers.get(name);
  if (value === null) throw new Error(`${name} missing`);
  return value;
}

class RoutingD1 implements D1DatabaseLike {
  readonly #resolutions = new Map<string, ResolutionFixture>();
  readonly #nonces = new Set<string>();

  constructor(fixtures: readonly ResolutionFixture[]) {
    for (const fixture of fixtures)
      this.#resolutions.set(fixture.subjectKey, fixture);
  }

  prepare(query: string): D1PreparedStatementLike {
    return new RoutingStatement(this, query, []);
  }

  async batch<T = Record<string, unknown>>(
    statements: readonly D1PreparedStatementLike[],
  ): Promise<readonly D1ResultLike<T>[]> {
    return Promise.all(statements.map((statement) => statement.run<T>()));
  }

  async exec(): Promise<{ readonly count: number; readonly duration: number }> {
    return { count: 0, duration: 0 };
  }

  first(query: string, values: readonly D1Value[]): unknown {
    if (query.includes("INSERT INTO mc_internal_nonces")) {
      const nonce = String(values[0]);
      if (this.#nonces.has(nonce)) return null;
      this.#nonces.add(nonce);
      return { nonce };
    }
    if (query.includes("FROM mc_access_bindings AS b")) {
      const subjectKey = String(values[0]);
      const fixture = this.#resolutions.get(subjectKey);
      return fixture === undefined
        ? null
        : {
            credential_key: subjectKey,
            credential_kind: "service-token",
            space_id: fixture.spaceId,
            role: fixture.role ?? "interactive",
            binding_status: "active",
            binding_revision: 1,
            space_status: "active",
            space_revision: 1,
          };
    }
    return null;
  }
}

class RoutingStatement implements D1PreparedStatementLike {
  constructor(
    private readonly database: RoutingD1,
    private readonly query: string,
    private readonly values: readonly D1Value[],
  ) {}

  bind(...values: readonly D1Value[]): D1PreparedStatementLike {
    return new RoutingStatement(this.database, this.query, values);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    return this.database.first(this.query, this.values) as T | null;
  }

  async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    return { success: true, results: [] };
  }

  async run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    return { success: true, results: [] };
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    return [];
  }
}

function seededPermutation(length: number): number[] {
  const values = Array.from({ length }, (_, index) => index);
  let state = 0x6d_2b_79_f5;
  for (let index = values.length - 1; index > 0; index -= 1) {
    state = Math.imul(state ^ (state >>> 15), 1 | state);
    state ^= state + Math.imul(state ^ (state >>> 7), 61 | state);
    const swap = Math.floor(
      (((state ^ (state >>> 14)) >>> 0) / 4_294_967_296) * (index + 1),
    );
    [values[index], values[swap]] = [values[swap] ?? 0, values[index] ?? 0];
  }
  return values;
}
