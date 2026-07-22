import { describe, expect, it, vi } from "vitest";
import { DashboardClient, DashboardClientError } from "../src/client.js";

const TOKEN = "b".repeat(64);

const bootstrap = {
  protocolVersion: 1,
  csrfToken: TOKEN,
  space: { displayName: "Personal Cortex" },
  overview: {
    updatedAt: "2026-07-19T18:00:00.000Z",
    status: "healthy",
    chain: { sequence: 1, head: "sha256:head" },
    components: [],
    sources: [],
    backups: [],
  },
};

const search = {
  protocolVersion: 1,
  exact: [],
  semantic: [],
  partial: false,
  warnings: [],
};

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("DashboardClient", () => {
  it("uses only fixed same-origin endpoints and keeps the csrf token in memory", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(bootstrap))
      .mockResolvedValueOnce(json(search));
    const client = new DashboardClient(fetcher);

    await client.bootstrap();
    await client.search("retention", 7);

    expect(fetcher).toHaveBeenNthCalledWith(
      1,
      "/dashboard/v1/bootstrap",
      expect.objectContaining({ method: "GET", credentials: "same-origin" }),
    );
    expect(fetcher).toHaveBeenNthCalledWith(
      2,
      "/dashboard/v1/search",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        headers: expect.objectContaining({
          "X-Memory-Cortex-CSRF": TOKEN,
        }),
        body: JSON.stringify({
          protocolVersion: 1,
          query: "retention",
          limit: 7,
        }),
      }),
    );
  });

  it("cannot search before authenticated bootstrap", async () => {
    const client = new DashboardClient(vi.fn<typeof fetch>());
    await expect(client.search("anything")).rejects.toMatchObject({
      code: "authentication_required",
      status: 401,
    });
  });

  it("rejects malformed and oversized responses with a fixed code", async () => {
    const malformed = new DashboardClient(
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(json({ ...bootstrap, spaceId: "injected" })),
    );
    await expect(malformed.bootstrap()).rejects.toBeInstanceOf(
      DashboardClientError,
    );
    await expect(malformed.bootstrap()).rejects.toMatchObject({
      code: "response_invalid",
    });

    const oversized = new DashboardClient(
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response("{}", {
          headers: { "Content-Length": "999999" },
        }),
      ),
    );
    await expect(oversized.bootstrap()).rejects.toMatchObject({
      code: "response_invalid",
    });
  });

  it("renders only the server's fixed error code", async () => {
    const client = new DashboardClient(
      vi.fn<typeof fetch>().mockResolvedValue(
        json(
          {
            protocolVersion: 1,
            error: {
              code: "dashboard_forbidden",
              secretDetail: "must never render",
            },
          },
          403,
        ),
      ),
    );
    await expect(client.bootstrap()).rejects.toMatchObject({
      code: "dashboard_forbidden",
      status: 403,
      message: "dashboard_forbidden",
    });
  });
});
