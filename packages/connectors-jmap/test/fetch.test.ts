import { describe, expect, it } from "vitest";

import {
  createJmapFetch,
  JmapConnectorError,
  type JmapFetchRequest,
} from "../src/index.js";

const SESSION_URL = "https://mail.synthetic.invalid/.well-known/jmap";
const API_URL = "https://api.synthetic.invalid/jmap/api";

function request(overrides: Partial<JmapFetchRequest> = {}): JmapFetchRequest {
  return {
    purpose: "session",
    method: "GET",
    headers: {
      Authorization: "Bearer access-token-synthetic",
      Accept: "application/json",
    },
    ...overrides,
  };
}

describe("JMAP Node 22 transport", () => {
  it("pins bearer requests to configured origins and leaves redirects manual", async () => {
    const calls: { readonly input: string; readonly init?: RequestInit }[] = [];
    const fetchImplementation: typeof globalThis.fetch = async (
      input,
      init,
    ) => {
      calls.push({
        input: String(input),
        ...(init === undefined ? {} : { init }),
      });
      return new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const fetch = createJmapFetch({
      sessionUrl: SESSION_URL,
      approvedOrigins: ["https://api.synthetic.invalid"],
      fetch: fetchImplementation,
    });

    const session = await fetch(SESSION_URL, request());
    for await (const _chunk of session.body) {
      // Consume the streaming body so its finite timeout is released.
    }
    const api = await fetch(
      API_URL,
      request({
        purpose: "api",
        method: "POST",
        headers: {
          Authorization: "Bearer access-token-synthetic",
          Accept: "application/json",
          "Content-Type": "application/json; charset=utf-8",
        },
        body: "{}",
      }),
    );
    await api.cancelBody();

    expect(calls.map((call) => call.input)).toEqual([SESSION_URL, API_URL]);
    expect(calls[0]?.init).toMatchObject({
      redirect: "manual",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    expect(calls[1]?.init?.body).toBe("{}");
  });

  it("rejects unapproved origins and malformed authorization before network I/O", async () => {
    let calls = 0;
    const fetchImplementation: typeof globalThis.fetch = async () => {
      calls += 1;
      return new Response("{}");
    };
    const fetch = createJmapFetch({
      sessionUrl: SESSION_URL,
      approvedOrigins: ["https://api.synthetic.invalid"],
      fetch: fetchImplementation,
    });

    await expect(
      fetch("https://unapproved.synthetic.invalid/session", request()),
    ).rejects.toBeInstanceOf(JmapConnectorError);
    await expect(
      fetch(
        API_URL,
        request({
          purpose: "api",
          method: "POST",
          headers: {
            Authorization: "Bearer token\r\nInjected: yes",
            Accept: "application/json",
            "Content-Type": "application/json; charset=utf-8",
          },
          body: "{}",
        }),
      ),
    ).rejects.toMatchObject({ code: "hostile-link" });
    expect(calls).toBe(0);
  });

  it("permits explicit loopback HTTP for local sandbox servers only", async () => {
    const fetchImplementation: typeof globalThis.fetch = async () =>
      new Response("{}");
    expect(() =>
      createJmapFetch({
        sessionUrl: "http://127.0.0.1:8080/.well-known/jmap",
        fetch: fetchImplementation,
      }),
    ).not.toThrow();
    expect(() =>
      createJmapFetch({
        sessionUrl: "http://192.0.2.1/.well-known/jmap",
        fetch: fetchImplementation,
      }),
    ).toThrow(JmapConnectorError);
  });
});
