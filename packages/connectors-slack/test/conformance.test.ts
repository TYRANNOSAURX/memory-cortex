import { describe, expect, it } from "vitest";

import {
  type ConnectorCursor,
  type SourceConnector,
} from "@memory-cortex/connector-sdk";
import { runConnectorConformance } from "@memory-cortex/connector-sdk/testing";

import { messageExternalId } from "../src/index.js";
import {
  CHANNEL_ID,
  SyntheticSlackApi,
  connector,
  rootMessage,
  settings,
} from "./helpers.js";

describe("Slack public SDK conformance", () => {
  it("passes deterministic lifecycle, source-failure, and recovery checks", async () => {
    const report = await runConnectorConformance({
      createSubject() {
        const initialTs = "1893456000.000001";
        const incrementalTs = "1893456001.000001";
        const api = new SyntheticSlackApi([rootMessage(initialTs)]);
        return {
          connector: connector(api),
          crashAfterApplyAtSequence: 1,
          advanceIncremental() {
            api.add(rootMessage(incrementalTs, "Incremental synthetic"));
          },
          advanceDelete() {
            api.remove(initialTs);
            return messageExternalId(CHANNEL_ID, initialTs);
          },
        };
      },
      source: {
        authenticationFailed: {
          create: authenticationFailureConnector,
          operation: "authenticate",
          retryable: false,
        },
        throttled: {
          create: throttledConnector,
          operation: "poll",
          retryable: true,
          retryAfterMs: 3_000,
        },
        reauthorization: async () => {
          const api = new SyntheticSlackApi();
          return connector(api, {
            accessTokens: {
              getAccessToken: async () => "synthetic-slack-access-value",
              authState: async () => ({
                status: "reauth-required",
                secretRefs: [],
                metadata: {},
              }),
            },
          });
        },
        cursorRecovery: {
          create: async () => connector(new SyntheticSlackApi()),
          cursor: invalidCursor(),
          code: "cursor-invalid",
        },
      },
    });

    expect(report.status).toBe("passed");
    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "checkpoint-replay", status: "passed" }),
        expect.objectContaining({ id: "deletes", status: "passed" }),
        expect.objectContaining({
          id: "source-authentication-failure",
          status: "passed",
        }),
        expect.objectContaining({ id: "source-throttling", status: "passed" }),
        expect.objectContaining({
          id: "source-reauthorization",
          status: "passed",
        }),
        expect.objectContaining({ id: "cursor-recovery", status: "passed" }),
      ]),
    );
  });
});

async function authenticationFailureConnector(): Promise<SourceConnector> {
  const api = new SyntheticSlackApi();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    api.queueFailure("auth.test", {
      status: 200,
      body: { ok: false, error: "invalid_auth" },
    });
  }
  return connector(api);
}

async function throttledConnector(): Promise<SourceConnector> {
  const api = new SyntheticSlackApi();
  api.queueFailure("conversations.info", {
    status: 429,
    body: { ok: false, error: "ratelimited" },
    headers: { "Retry-After": "3" },
  });
  return connector(api, {
    settings: settings({
      maxThrottleRetries: 0,
      maxRetryAfterMs: 3_000,
    }),
  });
}

function invalidCursor(): ConnectorCursor {
  return {
    connectorId: "slack-synthetic-installation",
    sequence: 5,
    position: { formatVersion: 999 },
  };
}
