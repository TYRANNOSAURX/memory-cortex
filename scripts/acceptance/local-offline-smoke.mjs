import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { TextEncoder } from "node:util";

import {
  OllamaEmbedder,
  OllamaFactExtractor,
} from "../../packages/adapters-ollama/dist/index.js";
import { SqliteVecVectorStore } from "../../packages/adapters-local-vector/dist/index.js";
import { LocalSnapshotService } from "../../packages/local-backup/dist/index.js";
import {
  approveLocalFolderPreview,
  openLocalFolderRuntime,
  previewLocalFolder,
} from "../../packages/local-connector-runtime/dist/index.js";
import {
  composeLocalRuntime,
  reconcileRestoredLocalProjections,
} from "../../packages/local-runtime/dist/index.js";
import {
  LocalClaudeHookRuntime,
  LocalSessionSpoolDrainer,
} from "../../packages/local-hooks/dist/index.js";

const observedAt = "2035-06-07T08:09:10.000Z";
const parent = await realpath(
  await mkdtemp(join(tmpdir(), "memory-cortex-offline-acceptance-")),
);
const root = join(parent, "data");
const source = join(parent, "source");
const transcript = join(parent, "transcript.jsonl");
const snapshot = join(parent, "snapshot");
const restored = join(parent, "restored");
const secretCanary = [
  "offline",
  "secret",
  randomBytes(20).toString("hex"),
].join("-");
const requests = [];
const originalFetch = globalThis.fetch;
let provider;

try {
  await mkdir(root, { mode: 0o700 });
  await mkdir(source);
  provider = await localProvider();
  globalThis.fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
    );
    if (!isLoopback(url)) {
      throw new Error("Offline acceptance blocked a non-loopback request");
    }
    requests.push(url.href);
    return originalFetch(input, init);
  };

  const interactive = await semanticRuntime(root, "interactive", provider.url);
  await mcpRoundTrip(interactive.runtime, "Offline interactive marker");

  await writeFile(
    transcript,
    `${JSON.stringify({
      type: "user",
      userType: "external",
      message: {
        role: "user",
        content: `Offline session marker\nAuthorization: Bearer ${secretCanary}`,
      },
    })}\n`,
    { mode: 0o600 },
  );
  await chmod(transcript, 0o600);
  const hook = new LocalClaudeHookRuntime({
    root,
    runtime: interactive.runtime,
    transcriptRoots: [parent],
    now: () => new Date(observedAt),
  });
  const queued = await hook.execute({
    session_id: "raw-offline-session-id",
    transcript_path: transcript,
    cwd: parent,
    hook_event_name: "SessionEnd",
    reason: "other",
  });
  assert(queued.exitCode === 0, "SessionEnd hook failed");
  assert(hook.state.counts().pending === 1, "SessionEnd was not spooled");
  hook.close();
  await interactive.close();

  const miner = await semanticRuntime(root, "session-miner", provider.url);
  const drainer = new LocalSessionSpoolDrainer({
    root,
    runtime: miner.runtime,
    now: () => new Date(observedAt),
  });
  const drained = await drainer.drain();
  assert(
    drained.completed === 1 && drained.accepted === 1,
    "Offline session mining did not commit one fact",
  );
  drainer.close();
  await miner.close();

  await writeFile(join(source, "safe.txt"), "Offline folder marker");
  const privateKeyLabel = ["PRIVATE", "KEY"].join(" ");
  await writeFile(
    join(source, "quarantined.txt"),
    `-----BEGIN ${privateKeyLabel}-----\n${secretCanary}\n-----END ${privateKeyLabel}-----`,
  );
  const connector = await semanticRuntime(root, "connector", provider.url);
  const folderConfig = {
    connectorInstanceId: "offline-folder",
    source: "offline-folder-source",
    allowedRoots: [source],
    extensions: [".txt"],
  };
  const preview = await previewLocalFolder(
    connector.runtime.space,
    folderConfig,
  );
  const folder = await openLocalFolderRuntime({
    root,
    target: connector.runtime,
    config: folderConfig,
    approval: approveLocalFolderPreview(preview),
    schedule: { enabled: true, intervalMs: 60_000, revision: 1 },
  });
  const postOpenPreview = await previewLocalFolder(
    connector.runtime.space,
    folderConfig,
  );
  assert(
    postOpenPreview.bindingDigest === preview.bindingDigest,
    "Folder approval binding drifted after runtime initialization",
  );
  const synced = await folder.sync();
  assert(
    synced.outcome === "synced",
    `Offline folder did not synchronize: ${JSON.stringify(synced)}`,
  );
  assert(
    synced.sourcesQuarantined === 1,
    "Secret-bearing folder source was not quarantined",
  );
  await folder.close();
  await connector.close();

  const reader = await semanticRuntime(root, "interactive", provider.url);
  await expectSearch(reader.runtime, "Offline session marker");
  await expectSearch(reader.runtime, "Offline folder marker");
  const promptHook = new LocalClaudeHookRuntime({
    root,
    runtime: reader.runtime,
    transcriptRoots: [parent],
    now: () => new Date(observedAt),
  });
  const prompt = await promptHook.execute({
    session_id: "offline-prompt-session",
    transcript_path: transcript,
    cwd: parent,
    hook_event_name: "UserPromptSubmit",
    prompt: "What is the offline interactive marker?",
  });
  assert(
    prompt.stdout.includes("Offline interactive marker"),
    "Prompt hook did not inject trusted local memory",
  );
  assert(
    !prompt.stdout.includes("Offline folder marker"),
    "Prompt hook injected unpromoted connector memory",
  );
  promptHook.close();
  await reader.close();

  const snapshots = new LocalSnapshotService({
    now: () => new Date(observedAt),
  });
  const created = await snapshots.create({
    sourceRoot: root,
    snapshotRoot: snapshot,
  });
  await snapshots.verify({ snapshotRoot: snapshot });
  const restoredResult = await snapshots.restore({
    snapshotRoot: snapshot,
    targetRoot: restored,
  });
  assert(
    restoredResult.requiresProjectionReconcile === true,
    "Restore did not require projection reconciliation",
  );
  const restoredRuntime = await semanticRuntime(
    restored,
    "interactive",
    provider.url,
  );
  const reconciled = await reconcileRestoredLocalProjections({
    root: restored,
    runtimes: [restoredRuntime.runtime],
  });
  assert(reconciled.status === "complete", "Restore reconciliation failed");
  await expectSearch(restoredRuntime.runtime, "Offline session marker");
  await expectSearch(restoredRuntime.runtime, "Offline folder marker");
  await restoredRuntime.close();

  await assertAbsentFromTree(root, secretCanary);
  await assertAbsentFromTree(snapshot, secretCanary);
  await assertAbsentFromTree(restored, secretCanary);
  assert(requests.length > 0, "Offline acceptance did not exercise a model");
  assert(
    requests.every((request) => isLoopback(new URL(request))),
    "Offline acceptance observed a non-loopback model request",
  );

  process.stdout.write(
    `${JSON.stringify({
      mode: "fully-local",
      network: "loopback-only",
      mcp: "passed",
      hooks: "passed",
      sessionMining: "passed",
      folders: "passed",
      backupRestore: "passed",
      secretCanary: "absent",
      snapshotFiles: created.files,
      providerRequests: requests.length,
    })}\n`,
  );
} finally {
  globalThis.fetch = originalFetch;
  await provider?.close();
  await rm(parent, { recursive: true, force: true });
}

async function localProvider() {
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (request.url === "/api/embed") {
        const input = Array.isArray(body.input) ? body.input : [];
        return send(response, {
          embeddings: input.map((text) => embedding(String(text))),
        });
      }
      if (request.url === "/api/generate") {
        const prompt = String(body.prompt ?? "");
        const sourceText = prompt.slice(prompt.indexOf("\n") + 1);
        let decoded = "";
        try {
          decoded = JSON.parse(sourceText);
        } catch {
          decoded = sourceText;
        }
        const evidence = decoded.includes("Offline session marker")
          ? "Offline session marker"
          : "";
        return send(response, {
          response: JSON.stringify({
            facts:
              evidence.length === 0
                ? []
                : [
                    {
                      fact: {
                        entityId: "offline-session",
                        path: "/acceptance/session",
                        attribute: "marker",
                        value: { type: "string", value: evidence },
                      },
                      confidence: 0.99,
                      evidence,
                    },
                  ],
          }),
        });
      }
      response.writeHead(404).end();
    } catch {
      response.writeHead(400).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Offline provider did not bind a loopback port");
  }
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function send(response, body) {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function embedding(text) {
  const bytes = createHash("sha256").update(text).digest();
  return [(bytes[0] + 1) / 256, (bytes[1] + 1) / 256, (bytes[2] + 1) / 256];
}

async function semanticRuntime(dataRoot, authority, baseUrl) {
  const embedder = new OllamaEmbedder({
    baseUrl,
    model: "offline-embedding-model",
    expectedDimensions: 3,
  });
  const extractor = new OllamaFactExtractor({
    baseUrl,
    model: "offline-extraction-model",
  });
  const vectors = new SqliteVecVectorStore({
    root: dataRoot,
    model: "offline-embedding-model",
    dimensions: 3,
    generation: 0,
  });
  try {
    const runtime = await composeLocalRuntime({
      root: dataRoot,
      profile: "ollama-local",
      identity: identity(authority),
      embedder,
      vectorStore: vectors,
      factExtractor: extractor,
    });
    return {
      runtime,
      async close() {
        try {
          await runtime.close();
        } finally {
          vectors.close();
        }
      },
    };
  } catch (error) {
    vectors.close();
    throw error;
  }
}

function identity(authority) {
  const capabilities = {
    interactive: [
      "memory:read",
      "memory:write",
      "memory:promote",
      "operations:read",
    ],
    "session-miner": ["memory:read", "memory:write", "operations:read"],
    connector: [
      "memory:read",
      "memory:write",
      "source:read",
      "source:manage",
      "operations:read",
    ],
  }[authority];
  if (capabilities === undefined) throw new Error("Invalid local authority");
  return {
    spaceId: `spc-v1:${"e".repeat(64)}`,
    principalId: `offline-${authority}`,
    authority,
    capabilities,
  };
}

async function mcpRoundTrip(runtime, marker) {
  const responses = [];
  await runtime.runStdio({
    input: (async function* () {
      for (const message of [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "offline-acceptance", version: "1" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "memory.remember",
            arguments: {
              entityId: "offline-interactive",
              path: "/acceptance/interactive",
              attribute: "marker",
              content: marker,
            },
          },
        },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "memory.search",
            arguments: { query: marker, limit: 10 },
          },
        },
      ]) {
        yield new TextEncoder().encode(`${JSON.stringify(message)}\n`);
      }
    })(),
    output: {
      write(chunk) {
        responses.push(JSON.parse(chunk));
        return true;
      },
      async waitForDrain() {},
    },
    diagnostics: { report: () => undefined },
  });
  const search = responses.find((response) => response.id === 3);
  assert(
    JSON.stringify(search).includes(marker),
    "Direct stdio MCP write/search round-trip failed",
  );
}

async function expectSearch(runtime, marker) {
  const result = await runtime.search.search(runtime.space, {
    protocolVersion: 1,
    query: marker,
    limit: 10,
    includeProvenance: true,
  });
  assert(
    [...result.exact, ...result.semantic].some(({ document }) =>
      document.excerpt.includes(marker),
    ),
    `Local search did not return ${marker}`,
  );
}

async function assertAbsentFromTree(directory, canary) {
  const pending = [directory];
  while (pending.length > 0) {
    const current = pending.pop();
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
      } else if (
        entry.isFile() &&
        (await stat(path)).size <= 128 * 1_024 * 1_024
      ) {
        const bytes = await readFile(path);
        assert(
          !bytes.includes(Buffer.from(canary)),
          "Secret canary reached local durable state",
        );
      }
    }
  }
}

function isLoopback(url) {
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
  );
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
