import { describe, expect, it } from "vitest";

import { createNotionFetch } from "../src/index.js";
import { TOKEN } from "./fixtures.js";

const HEADERS = Object.freeze({
  Authorization: `Bearer ${TOKEN}`,
  Accept: "application/json",
  "Content-Type": "application/json",
  "Notion-Version": "2026-03-11",
});

describe("Notion web transport", () => {
  it("pins the official origin and refuses URL credentials, fragments, and invalid bodies", async () => {
    let calls = 0;
    const fetch = createNotionFetch({
      fetch: async () => {
        calls += 1;
        return new Response("{}");
      },
    });
    const credentialUrl = new URL("https://api.notion.com/v1/users/me");
    credentialUrl.username = "user";
    credentialUrl.password = "pass";
    const invalid = [
      "https://hostile.invalid/v1/users/me",
      credentialUrl.toString(),
      "https://api.notion.com:444/v1/users/me",
      "https://api.notion.com/v1/users/me#fragment",
      "https://api.notion.com/not-v1/users/me",
    ];
    for (const url of invalid) {
      await expect(
        fetch(url, { method: "GET", headers: HEADERS }),
      ).rejects.toMatchObject({ code: "hostile-link", retryable: false });
    }
    await expect(
      fetch("https://api.notion.com/v1/users/me", {
        method: "GET",
        headers: HEADERS,
        body: "{}",
      }),
    ).rejects.toMatchObject({ code: "hostile-link" });
    await expect(
      fetch("https://api.notion.com/v1/search", {
        method: "POST",
        headers: HEADERS,
      }),
    ).rejects.toMatchObject({ code: "hostile-link" });
    expect(calls).toBe(0);
  });

  it("uses a redirect-free credential-free request and supports GET and POST", async () => {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const fetch = createNotionFetch({
      fetch: async (input, init) => {
        calls.push({
          input: String(input),
          ...(init === undefined ? {} : { init }),
        });
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    const get = await fetch("https://api.notion.com/v1/users/me", {
      method: "GET",
      headers: HEADERS,
    });
    await drain(get.body);
    const post = await fetch(
      "https://api.notion.com/v1/data_sources/example/query",
      {
        method: "POST",
        headers: HEADERS,
        body: '{"page_size":1}',
      },
    );
    await drain(post.body);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.init).toMatchObject({
      method: "GET",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    expect(calls[1]?.init).toMatchObject({
      method: "POST",
      body: '{"page_size":1}',
      redirect: "error",
      credentials: "omit",
    });
  });

  it("applies one timeout to headers and body consumption", async () => {
    const headerFetch = createNotionFetch({
      timeoutMs: 5,
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error("synthetic header abort")),
            { once: true },
          );
        }),
    });
    await expect(
      headerFetch("https://api.notion.com/v1/users/me", {
        method: "GET",
        headers: HEADERS,
      }),
    ).rejects.toMatchObject({ code: "provider-unavailable", retryable: true });

    const bodyFetch = createNotionFetch({
      timeoutMs: 5,
      fetch: async (_input, init) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener(
                "abort",
                () => controller.error(new Error("synthetic body abort")),
                { once: true },
              );
            },
          }),
        ),
    });
    const response = await bodyFetch("https://api.notion.com/v1/users/me", {
      method: "GET",
      headers: HEADERS,
    });
    const iterator = response.body[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toMatchObject({
      code: "provider-unavailable",
      retryable: true,
    });
  });

  it("composes caller cancellation into the underlying fetch", async () => {
    const caller = new AbortController();
    let underlyingSignal: AbortSignal | undefined;
    const fetch = createNotionFetch({
      timeoutMs: 30_000,
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          underlyingSignal = init?.signal ?? undefined;
          underlyingSignal?.addEventListener(
            "abort",
            () => reject(new Error("synthetic abort")),
            { once: true },
          );
        }),
    });
    const pending = fetch("https://api.notion.com/v1/users/me", {
      method: "GET",
      headers: HEADERS,
      signal: caller.signal,
    });
    expect(underlyingSignal?.aborted).toBe(false);
    caller.abort();
    await expect(pending).rejects.toMatchObject({
      code: "provider-unavailable",
      retryable: true,
    });
    expect(underlyingSignal?.aborted).toBe(true);
  });
});

async function drain(body: AsyncIterable<Uint8Array>): Promise<void> {
  for await (const _chunk of body) {
    // Drain to release the transport timeout.
  }
}
