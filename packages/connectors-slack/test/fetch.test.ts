import { describe, expect, it } from "vitest";

import { createSlackFetch, type SlackFetchRequest } from "../src/index.js";

const REQUEST: SlackFetchRequest = {
  method: "GET",
  headers: { Authorization: "Bearer synthetic-slack-access" },
};

describe("Slack Node 22 transport", () => {
  it("pins requests to an allowed Slack API method and disables ambient state", async () => {
    const calls: {
      readonly input: unknown;
      readonly init: RequestInit | undefined;
    }[] = [];
    const fetch = createSlackFetch({
      fetch: async (input, init) => {
        calls.push({ input, init });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const response = await fetch(
      "https://slack.com/api/conversations.info?channel=C000SYNTHETIC",
      REQUEST,
    );
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body) chunks.push(chunk);

    expect(response.status).toBe(200);
    expect(new TextDecoder().decode(chunks[0])).toContain('"ok":true');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init).toMatchObject({
      method: "GET",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
  });

  const credentialUrl = new URL("https://slack.com/api/auth.test");
  credentialUrl.username = "user";

  it.each([
    "https://example.invalid/api/conversations.info",
    "https://slack.com.evil.invalid/api/conversations.info",
    "https://slack.com/api/conversations.list",
    "https://slack.com/api/conversations.info?token=synthetic-in-query",
    credentialUrl.toString(),
  ])("rejects hostile or unsupported target %s", async (url) => {
    const fetch = createSlackFetch({
      fetch: async () => new Response("{}", { status: 200 }),
    });
    await expect(fetch(url, REQUEST)).rejects.toMatchObject({
      code: "hostile-link",
      retryable: false,
    });
  });

  it("rejects malformed request capabilities and transport options", async () => {
    expect(() => createSlackFetch({ timeoutMs: 0 })).toThrowError(
      expect.objectContaining({ code: "configuration-invalid" }),
    );
    const fetch = createSlackFetch({
      fetch: async () => new Response("{}", { status: 200 }),
    });
    await expect(
      fetch("https://slack.com/api/auth.test", {
        method: "GET",
        headers: { Authorization: "synthetic" },
      }),
    ).rejects.toMatchObject({ code: "hostile-link" });
  });

  it("maps raw fetch failures to a fixed provider-unavailable error", async () => {
    const canary = "synthetic-network-canary";
    const fetch = createSlackFetch({
      fetch: async () => {
        throw new Error(canary);
      },
    });
    let failure: unknown;
    try {
      await fetch("https://slack.com/api/auth.test", REQUEST);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: "provider-unavailable",
      retryable: true,
    });
    expect(JSON.stringify(failure)).not.toContain(canary);
  });
});
