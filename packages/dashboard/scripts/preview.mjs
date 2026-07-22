/* global Headers, Request, Response */

import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { createSpaceContext } from "@memory-cortex/contracts";
import {
  DashboardApi,
  dashboardStaticSecurityHeaders,
} from "../dist/lib/index.js";

const host = "127.0.0.1";
const port = Number(
  process.env["MEMORY_CORTEX_DASHBOARD_PREVIEW_PORT"] ?? 4178,
);
const origin = `http://${host}:${port}`;
const root = fileURLToPath(new URL("../dist/ui/", import.meta.url));

const space = createSpaceContext({
  spaceId: "synthetic-preview-space",
  principalId: "synthetic-preview-principal",
  authority: "interactive",
  capabilities: [
    "memory:read",
    "source:read",
    "backup:read",
    "operations:read",
  ],
});

const overview = {
  updatedAt: "2026-07-19T18:12:00.000Z",
  status: "healthy",
  chain: {
    sequence: 12847,
    head: "sha256:8d7fb3772fea5fd67a8e288a08c4514ee8bbf57ac3c7eaf69e248cf8f974bf80",
  },
  components: [
    { name: "Ledger", status: "healthy", code: "chain_verified" },
    { name: "Exact index", status: "healthy", code: "index_ready" },
    { name: "Vector index", status: "healthy", code: "generation_4" },
  ],
  sources: [
    {
      name: "Team notes",
      type: "Local folder",
      lastSyncAt: "2026-07-19T18:10:00.000Z",
      documentCount: 338,
      status: "healthy",
    },
    {
      name: "Engineering",
      type: "Slack",
      lastSyncAt: "2026-07-19T18:08:00.000Z",
      documentCount: 5821,
      status: "healthy",
    },
    {
      name: "Product wiki",
      type: "Notion",
      lastSyncAt: "2026-07-19T17:58:00.000Z",
      documentCount: 1244,
      status: "healthy",
    },
    {
      name: "Primary calendar",
      type: "CalDAV",
      lastSyncAt: "2026-07-19T17:41:00.000Z",
      documentCount: 492,
      status: "degraded",
    },
  ],
  backups: [
    {
      createdAt: "2026-07-19T16:00:00.000Z",
      snapshotId: "backup-20260719-1600",
      chainHeight: 12847,
      storedBytes: 18874368,
      verified: true,
    },
    {
      createdAt: "2026-07-19T10:00:00.000Z",
      snapshotId: "backup-20260719-1000",
      chainHeight: 12792,
      storedBytes: 18350080,
      verified: true,
    },
    {
      createdAt: "2026-07-19T04:00:00.000Z",
      snapshotId: "backup-20260719-0400",
      chainHeight: 12741,
      storedBytes: 17825792,
      verified: true,
    },
  ],
};

function provenance(sourceId, documentId, factOrChunkId, hash) {
  return [
    {
      kind: "connector",
      sourceId,
      documentId,
      factOrChunkId,
      observedAt: "2026-07-18T21:32:00.000Z",
      hash,
    },
  ];
}

const searchResult = {
  protocolVersion: 1,
  exact: [
    {
      title: "Storage retention decision",
      excerpt:
        "Source objects remain available for thirty days after extraction. Verified backups retain the ledger without connector credentials.",
      score: 1,
      source: "Product wiki",
      documentId: "notion:storage-retention-2026-06-12",
      provenance: provenance(
        "notion:product-wiki",
        "notion:storage-retention-2026-06-12",
        "chunk:7b4ef41",
        "sha256:9fffe63a601799fa7bfa8ef40b995b9f942db670b4b7fb99a6f4ed64a371b84d",
      ),
    },
    {
      title: "Recovery and retention runbook",
      excerpt:
        "Restore rehearsals verify chain sequence, object checksums, and the active embedding generation before traffic returns.",
      score: 0.842,
      source: "Team notes",
      documentId: "folder:runbooks/recovery.md",
      provenance: provenance(
        "folder:team-notes",
        "folder:runbooks/recovery.md",
        "chunk:2d314c0",
        "sha256:b88e65ccfd21cbcaf6171e8af9cd9d06f29d834de6bf5146019e118d397012fd",
      ),
    },
  ],
  semantic: [
    {
      title: "Why backups omit credentials",
      excerpt:
        "Connector authorization is restored separately so a backup can never become a portable credential bundle.",
      score: 0.927,
      source: "Engineering",
      documentId: "slack:C04-memory:1718749800.004200",
      provenance: provenance(
        "slack:engineering",
        "slack:C04-memory:1718749800.004200",
        "chunk:36cc813",
        "sha256:07e27d39272890a74bf4fa44aab18d8f173b44b76a3af3386dfcc0bb4c5058f0",
      ),
    },
    {
      title: "Object lifecycle notes",
      excerpt:
        "Raw source objects use a bounded lifecycle while normalized facts remain auditable through their provenance chain.",
      score: 0.881,
      source: "Product wiki",
      documentId: "notion:object-lifecycle",
      provenance: provenance(
        "notion:product-wiki",
        "notion:object-lifecycle",
        "chunk:aa113d9",
        "sha256:97f9c71cf08307701e973914619b83eff5668a85417093c9cf3b40b139a2670b",
      ),
    },
    {
      title: "Restore drill checklist",
      excerpt:
        "Every release candidate restores a versioned snapshot into an empty target and verifies the final chain head.",
      score: 0.847,
      source: "Team notes",
      documentId: "folder:checklists/restore-drill.md",
      provenance: provenance(
        "folder:team-notes",
        "folder:checklists/restore-drill.md",
        "chunk:0c91fbb",
        "sha256:3d628f799a9bd0aceb1fe8429ba1aa7ff0b43c509dfd5e568ccf5fa08d748e9d",
      ),
    },
  ],
  partial: false,
  warnings: [],
};

const api = new DashboardApi({
  origin,
  secureCookies: false,
  authenticator: {
    async authenticate() {
      return { space, displayName: "Personal Cortex" };
    },
  },
  dataSource: {
    async overview(requestSpace) {
      if (requestSpace !== space) throw new Error("ambient space mismatch");
      return overview;
    },
    async search(requestSpace) {
      if (requestSpace !== space) throw new Error("ambient space mismatch");
      return searchResult;
    },
  },
});

const contentTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

async function requestBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 8_192) throw new Error("preview request too large");
    chunks.push(chunk);
  }
  return chunks.length === 0 ? undefined : Buffer.concat(chunks);
}

async function apiResponse(request) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) headers.set(name, value.join(", "));
    else if (value !== undefined) headers.set(name, value);
  }
  const body = await requestBody(request);
  return api.handle(
    new Request(new URL(request.url ?? "/", origin), {
      method: request.method,
      headers,
      ...(body === undefined ? {} : { body }),
    }),
  );
}

async function staticResponse(pathname, method) {
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405 });
  }
  const decoded = decodeURIComponent(pathname);
  const relative = decoded === "/" ? "index.html" : decoded.slice(1);
  const safe = normalize(relative);
  if (safe.startsWith("..") || safe.includes("\0")) {
    return new Response("Not Found", { status: 404 });
  }
  let path = join(root, safe);
  try {
    if (!(await stat(path)).isFile()) path = join(root, "index.html");
  } catch {
    path = join(root, "index.html");
  }
  const bytes = await readFile(path);
  const headers = new Headers(dashboardStaticSecurityHeaders());
  headers.set(
    "Content-Type",
    contentTypes[extname(path)] ?? "application/octet-stream",
  );
  return new Response(method === "HEAD" ? null : bytes, { headers });
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", origin);
    const result = url.pathname.startsWith("/dashboard/v1/")
      ? await apiResponse(request)
      : await staticResponse(url.pathname, request.method ?? "GET");
    process.stdout.write(
      `[fixture] ${request.method ?? "GET"} ${url.pathname} ${result.status}\n`,
    );
    response.writeHead(
      result.status,
      Object.fromEntries(result.headers.entries()),
    );
    response.end(Buffer.from(await result.arrayBuffer()));
  } catch {
    response.writeHead(500, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.end("Preview server error");
  }
});

server.listen(port, host, () => {
  process.stdout.write(
    `Synthetic dashboard fixture (never production): ${origin}\n`,
  );
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
