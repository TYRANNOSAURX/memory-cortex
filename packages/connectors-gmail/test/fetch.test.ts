import { describe, expect, it } from "vitest";

import { createGmailFetch } from "../src/index.js";

describe("Gmail Node fetch transport", () => {
  it("pins the Gmail origin, disables redirects and ambient credentials, and streams bytes", async () => {
    const calls: Array<{
      readonly input: unknown;
      readonly init: RequestInit;
    }> = [];
    const fetchImplementation: typeof globalThis.fetch = async (
      input,
      init,
    ) => {
      calls.push({ input, init: init ?? {} });
      return new Response("synthetic", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const secret = generatedCanary(7);
    const fetch = createGmailFetch({
      timeoutMs: 1_000,
      fetch: fetchImplementation,
    });
    const response = await fetch(
      "https://gmail.googleapis.com/gmail/v1/users/me/profile",
      {
        method: "GET",
        headers: { Authorization: `Bearer ${secret}` },
      },
    );
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body) chunks.push(chunk);

    expect(response.status).toBe(200);
    expect(new TextDecoder().decode(chunks[0])).toBe("synthetic");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init).toMatchObject({
      method: "GET",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("rejects hostile origins before fetch and aborts a stalled body with a fixed error", async () => {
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
    const fetch = createGmailFetch({
      timeoutMs: 5,
      fetch: fetchImplementation,
    });
    await expect(
      fetch("https://hostile.invalid/gmail/v1/users/me/profile", {
        method: "GET",
        headers: { Authorization: `Bearer ${generatedCanary(8)}` },
      }),
    ).rejects.toMatchObject({ code: "hostile-link", retryable: false });
    expect(calls).toBe(0);

    const response = await fetch(
      "https://gmail.googleapis.com/gmail/v1/users/me/profile",
      {
        method: "GET",
        headers: { Authorization: `Bearer ${generatedCanary(9)}` },
      },
    );
    const iterator = response.body[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toMatchObject({
      code: "provider-unavailable",
    });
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
    const fetch = createGmailFetch({
      timeoutMs: 30_000,
      fetch: fetchImplementation,
    });
    const pending = fetch(
      "https://gmail.googleapis.com/gmail/v1/users/me/profile",
      {
        method: "GET",
        headers: { Authorization: `Bearer ${generatedCanary(10)}` },
        signal: caller.signal,
      },
    );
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
    output += String.fromCharCode(65 + ((seed * 13 + index * 7) % 26));
  }
  return output;
}
