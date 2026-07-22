import { describe, expect, it } from "vitest";

import { createMicrosoftGraphFetch } from "../src/index.js";

describe("Microsoft Graph Node fetch transport", () => {
  it("pins one Graph cloud, rejects redirects and ambient credentials, and streams bytes", async () => {
    const calls: Array<{
      readonly input: unknown;
      readonly init: RequestInit;
    }> = [];
    const fetchImplementation: typeof globalThis.fetch = async (
      input,
      init,
    ) => {
      calls.push({ input, init: init ?? {} });
      return new Response("synthetic", { status: 200 });
    };
    const fetch = createMicrosoftGraphFetch({
      cloud: "us-gov-l4",
      timeoutMs: 1_000,
      fetch: fetchImplementation,
    });
    const response = await fetch(
      "https://graph.microsoft.us/v1.0/me/mailFolders/folder/messages/delta",
      {
        method: "GET",
        headers: { Authorization: `Bearer ${generatedCanary(1)}` },
      },
    );
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body) chunks.push(chunk);

    expect(new TextDecoder().decode(chunks[0])).toBe("synthetic");
    expect(calls[0]?.init).toMatchObject({
      method: "GET",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("rejects cross-cloud origins before fetch and times out a stalled body with a fixed error", async () => {
    let calls = 0;
    const fetchImplementation: typeof globalThis.fetch = async (
      _input,
      init,
    ) => {
      calls += 1;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener(
              "abort",
              () => controller.error(new Error("synthetic aborted body")),
              { once: true },
            );
          },
        }),
      );
    };
    const fetch = createMicrosoftGraphFetch({
      cloud: "global",
      timeoutMs: 5,
      fetch: fetchImplementation,
    });
    await expect(
      fetch("https://graph.microsoft.us/v1.0/me/messages", {
        method: "GET",
        headers: { Authorization: `Bearer ${generatedCanary(2)}` },
      }),
    ).rejects.toMatchObject({ code: "hostile-link", retryable: false });
    expect(calls).toBe(0);

    const response = await fetch(
      "https://graph.microsoft.com/v1.0/me/messages",
      {
        method: "GET",
        headers: { Authorization: `Bearer ${generatedCanary(3)}` },
      },
    );
    await expect(
      response.body[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({ code: "provider-unavailable" });
    expect(calls).toBe(1);
  });

  it("composes the caller cancellation signal into the underlying fetch", async () => {
    const caller = new AbortController();
    let underlyingSignal: AbortSignal | undefined;
    const fetchImplementation: typeof globalThis.fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        underlyingSignal = init?.signal ?? undefined;
        underlyingSignal?.addEventListener(
          "abort",
          () => reject(new Error("synthetic abort")),
          { once: true },
        );
      });
    const fetch = createMicrosoftGraphFetch({
      cloud: "global",
      timeoutMs: 30_000,
      fetch: fetchImplementation,
    });
    const pending = fetch("https://graph.microsoft.com/v1.0/me/messages", {
      method: "GET",
      headers: { Authorization: `Bearer ${generatedCanary(4)}` },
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

function generatedCanary(seed: number): string {
  let output = "";
  for (let index = 0; index < 48; index += 1) {
    output += String.fromCharCode(65 + ((seed * 17 + index * 3) % 26));
  }
  return output;
}
