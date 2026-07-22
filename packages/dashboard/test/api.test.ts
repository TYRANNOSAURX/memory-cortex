import {
  createSpaceContext,
  type SpaceContext,
} from "@memory-cortex/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  DashboardApi,
  dashboardStaticSecurityHeaders,
  type DashboardDataSource,
  type DashboardIdentity,
} from "../src/api.js";
import {
  DASHBOARD_PROTOCOL_VERSION,
  type DashboardOverview,
  type DashboardSearchInput,
  type DashboardSearchResponse,
} from "../src/types.js";

const ORIGIN = "https://cortex.example";
const TOKEN = "a".repeat(64);

function space(
  capabilities: readonly (
    "memory:read" | "operations:read" | "operations:admin"
  )[] = ["memory:read", "operations:read"],
): SpaceContext {
  return createSpaceContext({
    spaceId: "space-personal",
    principalId: "principal-1",
    authority: "interactive",
    capabilities,
  });
}

function overview(): DashboardOverview {
  return {
    updatedAt: "2026-07-19T18:00:00.000Z",
    status: "healthy",
    chain: { sequence: 42, head: "sha256:ledger-head" },
    components: [{ name: "ledger", status: "healthy", code: "chain_verified" }],
    sources: [
      {
        name: "Local notes",
        type: "filesystem",
        lastSyncAt: "2026-07-19T17:59:00.000Z",
        documentCount: 12,
        status: "healthy",
      },
    ],
    backups: [
      {
        createdAt: "2026-07-19T16:00:00.000Z",
        snapshotId: "backup-42",
        chainHeight: 42,
        storedBytes: 4_096,
        verified: true,
      },
    ],
  };
}

function searchResult(): DashboardSearchResponse {
  return {
    protocolVersion: DASHBOARD_PROTOCOL_VERSION,
    exact: [
      {
        title: "Retention decision",
        excerpt: "Retain source objects for thirty days.",
        score: 1,
        source: "local-folder",
        documentId: "doc-1",
        provenance: [
          {
            kind: "connector",
            sourceId: "local-folder",
            documentId: "doc-1",
            factOrChunkId: "chunk-1",
            observedAt: "2026-07-19T17:00:00.000Z",
            hash: "sha256:source",
          },
        ],
      },
    ],
    semantic: [],
    partial: false,
    warnings: [],
  };
}

function harness(context = space()): {
  readonly api: DashboardApi;
  readonly overviewSpace: ReturnType<typeof vi.fn>;
  readonly searchSpace: ReturnType<typeof vi.fn>;
} {
  const identity: DashboardIdentity = {
    space: context,
    displayName: "Personal Cortex",
  };
  const overviewSpace = vi.fn<(value: SpaceContext) => void>();
  const searchSpace =
    vi.fn<(value: SpaceContext, input: DashboardSearchInput) => void>();
  const dataSource: DashboardDataSource = {
    async overview(value) {
      overviewSpace(value);
      return overview();
    },
    async search(value, input) {
      searchSpace(value, input);
      return searchResult();
    },
  };
  return {
    api: new DashboardApi({
      origin: ORIGIN,
      authenticator: {
        async authenticate() {
          return identity;
        },
      },
      dataSource,
      randomToken: () => TOKEN,
    }),
    overviewSpace,
    searchSpace,
  };
}

async function body(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

function searchRequest(
  payload: unknown = {
    protocolVersion: DASHBOARD_PROTOCOL_VERSION,
    query: "retention",
    limit: 10,
  },
): Request {
  return new Request(`${ORIGIN}/dashboard/v1/search`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Origin: ORIGIN,
      Cookie: `__Host-memory-cortex-dashboard-csrf=${TOKEN}`,
      "X-Memory-Cortex-CSRF": TOKEN,
    },
    body: JSON.stringify(payload),
  });
}

describe("DashboardApi", () => {
  it("bootstraps only one authenticated ambient space and sets a hardened cookie", async () => {
    const context = space();
    const { api, overviewSpace } = harness(context);
    const response = await api.handle(
      new Request(`${ORIGIN}/dashboard/v1/bootstrap`),
    );
    const value = await body(response);

    expect(response.status).toBe(200);
    expect(value).toMatchObject({
      protocolVersion: 1,
      csrfToken: TOKEN,
      space: { displayName: "Personal Cortex" },
    });
    expect(JSON.stringify(value)).not.toContain("space-personal");
    expect(JSON.stringify(value)).not.toContain("principal-1");
    expect(overviewSpace).toHaveBeenCalledWith(context);
    expect(response.headers.get("set-cookie")).toBe(
      `__Host-memory-cortex-dashboard-csrf=${TOKEN}; Path=/; HttpOnly; SameSite=Strict; Secure`,
    );
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it("binds search to that request's trusted context with no client space input", async () => {
    const context = space();
    const { api, searchSpace } = harness(context);
    const response = await api.handle(searchRequest());

    expect(response.status).toBe(200);
    expect(searchSpace).toHaveBeenCalledWith(context, {
      query: "retention",
      limit: 10,
    });
    expect(await body(response)).toMatchObject({
      protocolVersion: 1,
      partial: false,
    });
  });

  it.each([
    {
      name: "space injection",
      request: () =>
        searchRequest({
          protocolVersion: 1,
          query: "retention",
          limit: 10,
          spaceId: "other-space",
        }),
      status: 400,
      code: "invalid_request",
    },
    {
      name: "cross origin",
      request: () =>
        new Request(`${ORIGIN}/dashboard/v1/search`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            Origin: "https://attacker.example",
            Cookie: `__Host-memory-cortex-dashboard-csrf=${TOKEN}`,
            "X-Memory-Cortex-CSRF": TOKEN,
          },
          body: JSON.stringify({ protocolVersion: 1, query: "x", limit: 1 }),
        }),
      status: 403,
      code: "invalid_origin",
    },
    {
      name: "missing csrf cookie",
      request: () =>
        new Request(`${ORIGIN}/dashboard/v1/search`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            Origin: ORIGIN,
            "X-Memory-Cortex-CSRF": TOKEN,
          },
          body: JSON.stringify({ protocolVersion: 1, query: "x", limit: 1 }),
        }),
      status: 403,
      code: "invalid_csrf",
    },
    {
      name: "non-json body",
      request: () =>
        new Request(`${ORIGIN}/dashboard/v1/search`, {
          method: "POST",
          headers: {
            "Content-Type": "text/plain",
            Origin: ORIGIN,
            Cookie: `__Host-memory-cortex-dashboard-csrf=${TOKEN}`,
            "X-Memory-Cortex-CSRF": TOKEN,
          },
          body: "retention",
        }),
      status: 415,
      code: "invalid_content_type",
    },
  ])(
    "rejects $name without calling the data source",
    async ({ request, status, code }) => {
      const { api, searchSpace } = harness();
      const response = await api.handle(request());
      expect(response.status).toBe(status);
      expect(await body(response)).toEqual({
        protocolVersion: 1,
        error: { code },
      });
      expect(searchSpace).not.toHaveBeenCalled();
    },
  );

  it("rejects absent capabilities and maps authentication failures to fixed errors", async () => {
    const forbidden = harness(space(["memory:read"]));
    const forbiddenResponse = await forbidden.api.handle(
      new Request(`${ORIGIN}/dashboard/v1/bootstrap`),
    );
    expect(forbiddenResponse.status).toBe(403);
    expect(await body(forbiddenResponse)).toMatchObject({
      error: { code: "dashboard_forbidden" },
    });

    const api = new DashboardApi({
      origin: ORIGIN,
      authenticator: {
        async authenticate() {
          throw new Error("private authentication detail");
        },
      },
      dataSource: {
        async overview() {
          throw new Error("unused");
        },
        async search() {
          throw new Error("unused");
        },
      },
      randomToken: () => TOKEN,
    });
    const response = await api.handle(
      new Request(`${ORIGIN}/dashboard/v1/bootstrap`),
    );
    expect(response.status).toBe(401);
    expect(JSON.stringify(await body(response))).not.toContain("private");
  });

  it("exposes no mutation routes and serves restrictive static header guidance", async () => {
    const { api } = harness();
    const mutation = await api.handle(
      new Request(`${ORIGIN}/dashboard/v1/bootstrap`, { method: "DELETE" }),
    );
    expect(mutation.status).toBe(405);
    expect(await body(mutation)).toMatchObject({
      error: { code: "method_not_allowed" },
    });

    const headers = dashboardStaticSecurityHeaders();
    expect(headers["Content-Security-Policy"]).toContain("connect-src 'self'");
    expect(headers["Content-Security-Policy"]).toContain(
      "frame-ancestors 'none'",
    );
    expect(headers["Referrer-Policy"]).toBe("no-referrer");
  });
});
