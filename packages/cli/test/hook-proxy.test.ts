import {
  appendFile,
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  runNodeHookProxy,
  runSessionMaintenance,
  NodeSessionSpool,
  readTranscriptFile,
  type InstalledRuntimeConfig,
  type PersistentCredentialPort,
} from "../src/index.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

class Credentials implements PersistentCredentialPort {
  readonly reads: string[] = [];
  async put() {}
  async get(key: string) {
    this.reads.push(key);
    return new TextEncoder().encode(
      JSON.stringify({
        clientId: `client-${key}`,
        clientSecret: `private-${key}`,
      }),
    );
  }
  async delete() {}
}

describe("Node hook proxy", () => {
  it("routes retrieval and sanitized transcript extraction through distinct credentials", async () => {
    const directory = await testRoot();
    const transcript = join(
      directory,
      ["api_", "key=", "AbCdEfGhIjKlMnOpQrStUvWxYz123456", ".jsonl"].join(""),
    );
    const canary = "Bearer secret-canary-value-123456789";
    await writeFile(
      transcript,
      claudeTranscript(
        `ordinary fact Authorization: ${canary}`,
        "Assistant answer",
        "tool-noise-canary",
      ),
      { mode: 0o600 },
    );
    const credentials = new Credentials();
    const sessionSpool = await installedSpool(directory);
    const requests: { readonly url: string; readonly body: string }[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      requests.push({ url, body: String(init?.body ?? "") });
      return url.endsWith("/hooks/v1/extractions")
        ? Response.json(extractionReceipt())
        : Response.json({
            format: "memory-cortex/hook-result",
            version: 1,
            stdout: "",
          });
    };
    await invoke({
      config: runtime("cloud-native"),
      credentials,
      fetch,
      input: hook("UserPromptSubmit", transcript, {
        prompt: `remember this Authorization: ${canary}`,
      }),
    });
    const sessionEnd = await invoke({
      config: runtime("cloud-native"),
      credentials,
      fetch,
      input: hook("SessionEnd", transcript, { reason: "other" }),
      sessionSpool,
      now: () => new Date("2034-05-06T07:08:09.000Z"),
    });
    await invoke({
      config: runtime("cloud-native"),
      credentials,
      fetch,
      input: hook("SessionEnd", transcript, { reason: "other" }),
      sessionSpool,
      now: () => new Date("2034-05-06T07:08:09.000Z"),
    });

    expect(credentials.reads).toEqual(["credential.interactive"]);
    expect(requests.map(({ url }) => new URL(url).pathname)).toEqual([
      "/hooks/v1/execute",
    ]);
    const pendingDirectory = join(
      directory,
      "session-spool",
      "install-test",
      "pending",
    );
    const pending = await readdir(pendingDirectory);
    expect(pending).toHaveLength(1);
    const durable = await readFile(
      join(pendingDirectory, pending[0] ?? ""),
      "utf8",
    );
    expect(durable).not.toContain(canary);
    expect(durable).not.toContain(transcript);
    expect(durable).not.toContain("session-one");
    expect(durable).not.toContain("/workspace");
    expect(durable).toContain("[REDACTED:authorization]");
    expect(durable).not.toContain("tool-noise-canary");
    const drained = await runSessionMaintenance({
      config: runtime("cloud-native"),
      stateDirectory: directory,
      credentials,
      fetch,
      now: () => new Date("2034-05-06T07:08:09.000Z"),
    });
    expect(drained).toMatchObject({ completed: 1, retried: 0 });
    expect(credentials.reads).toEqual([
      "credential.interactive",
      "credential.session-miner",
    ]);
    expect(requests.map(({ url }) => new URL(url).pathname)).toEqual([
      "/hooks/v1/execute",
      "/hooks/v1/extractions",
    ]);
    expect(requests.map(({ body }) => body).join("\n")).not.toContain(canary);
    expect(requests[0]?.body).toContain("[REDACTED:authorization]");
    expect(requests[1]?.body).toContain("[REDACTED:authorization]");
    expect(requests[1]?.body).toContain('"sourceText"');
    expect(requests[1]?.body).toContain("User: ordinary fact");
    expect(requests[1]?.body).toContain("Assistant: Assistant answer");
    expect(requests[1]?.body).not.toContain("tool-noise-canary");
    expect(sessionEnd.stdout).toBe("");
    expect(sessionEnd.stderr).toBe("");
  });

  it("runs Codex hybrid only on fully scrubbed source and submits the schema result", async () => {
    const directory = await testRoot();
    const transcript = join(directory, "transcript.jsonl");
    const canary = "Authorization: Bearer source-secret-123456789";
    await writeFile(transcript, claudeTranscript(`ordinary ${canary}`), {
      mode: 0o600,
    });
    let extracted = "";
    let requestBody = "";
    let wakeups = 0;
    const credentials = new Credentials();
    const sessionSpool = await installedSpool(directory);
    const result = await invoke({
      config: runtime("codex-hybrid"),
      credentials,
      input: hook("SessionEnd", transcript, { reason: "clear" }),
      sessionSpool,
      onSessionQueued() {
        wakeups += 1;
      },
      fetch: vi.fn<typeof globalThis.fetch>(),
    });

    expect(extracted).toBe("");
    expect(wakeups).toBe(1);
    expect(result.stderr).toBe("");
    await runSessionMaintenance({
      config: runtime("codex-hybrid"),
      stateDirectory: directory,
      credentials,
      extraction: {
        async extract(input) {
          extracted = input.text;
          return { model: "gpt-5.4-mini", facts: [], warnings: [] };
        },
      },
      fetch: async (_input, init) => {
        requestBody = String(init?.body ?? "");
        return Response.json(extractionReceipt());
      },
    });

    expect(extracted).toContain("[REDACTED:authorization]");
    expect(extracted).not.toContain(canary);
    expect(requestBody).toContain('"result"');
    expect(requestBody).not.toContain(canary);
  });

  it("leaves durable work pending without submission when Codex is unavailable", async () => {
    const directory = await testRoot();
    const transcript = join(directory, "transcript.jsonl");
    await writeFile(transcript, claudeTranscript("ordinary transcript"), {
      mode: 0o600,
    });
    const fetch = vi.fn<typeof globalThis.fetch>();
    const credentials = new Credentials();
    const sessionSpool = await installedSpool(directory);
    const result = await invoke({
      config: runtime("codex-hybrid"),
      credentials,
      input: hook("SessionEnd", transcript, { reason: "other" }),
      sessionSpool,
      fetch,
    });
    const maintenance = await runSessionMaintenance({
      config: runtime("codex-hybrid"),
      stateDirectory: directory,
      credentials,
      extraction: {
        async extract() {
          throw new Error("provider-private-canary");
        },
      },
      fetch,
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(maintenance).toMatchObject({ retried: 1, completed: 0 });
    expect(result.stderr).not.toContain("provider-private-canary");
  });

  it("rejects symlinked, oversized, and quarantined transcripts before providers", async () => {
    const directory = await testRoot();
    const real = join(directory, "real.jsonl");
    const linked = join(directory, "linked.jsonl");
    const oversized = join(directory, "oversized.jsonl");
    const quarantined = join(directory, "quarantined.jsonl");
    await writeFile(real, "ordinary", { mode: 0o600 });
    await symlink(real, linked);
    await writeFile(oversized, Buffer.alloc(512 * 1_024 + 1, 0x61), {
      mode: 0o600,
    });
    await writeFile(
      quarantined,
      claudeTranscript(
        [
          "-----",
          "BEGIN ",
          "PRIVATE ",
          "KEY-----\nprivate-data\n-----END ",
          "PRIVATE ",
          "KEY-----",
        ].join(""),
      ),
      { mode: 0o600 },
    );
    const fetch = vi.fn<typeof globalThis.fetch>();
    const sessionSpool = await installedSpool(directory);
    for (const path of [linked, oversized]) {
      const result = await invoke({
        config: runtime("cloud-native"),
        credentials: new Credentials(),
        input: hook("SessionEnd", path, { reason: "other" }),
        sessionSpool,
        fetch,
      });
      expect(result.stderr).toBe("[memory-cortex] hook-unavailable\n");
    }
    const quarantinedResult = await invoke({
      config: runtime("cloud-native"),
      credentials: new Credentials(),
      input: hook("SessionEnd", quarantined, { reason: "other" }),
      sessionSpool,
      fetch,
    });
    expect(quarantinedResult.stdout).toBe("");
    expect(quarantinedResult.stderr).toMatch(
      /^(?:|\[memory-cortex\] hook-unavailable\n)$/,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("makes exact-only SessionEnd a no-op without reading credentials or transcript", async () => {
    const credentials = new Credentials();
    const fetch = vi.fn<typeof globalThis.fetch>();
    const result = await invoke({
      config: runtime("exact-only"),
      credentials,
      input: hook("SessionEnd", "/missing/transcript", { reason: "other" }),
      fetch,
    });
    expect(credentials.reads).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(result).toEqual({ stdout: "", stderr: "" });
  });

  it("fails open at the hard deadline without waiting for a spool provider", async () => {
    const directory = await testRoot();
    const transcript = join(directory, "deadline.jsonl");
    await writeFile(transcript, claudeTranscript("ordinary transcript"), {
      mode: 0o600,
    });
    const credentials = new Credentials();
    const fetch = vi.fn<typeof globalThis.fetch>();
    const started = performance.now();
    const result = await invoke({
      config: runtime("cloud-native"),
      credentials,
      fetch,
      input: hook("SessionEnd", transcript, { reason: "other" }),
      sessionSpool: {
        enqueue: () => new Promise<"created">(() => undefined),
      },
    });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(elapsed).toBeLessThan(800);
    expect(result).toEqual({
      stdout: "",
      stderr: "[memory-cortex] hook-unavailable\n",
    });
    expect(credentials.reads).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("loops through short reads and rejects same-handle mutation or non-owner files", async () => {
    const directory = await testRoot();
    const transcript = join(directory, "stable.jsonl");
    const content = claudeTranscript("stable user content", "stable answer");
    await writeFile(transcript, content, { mode: 0o600 });
    await expect(
      readTranscriptFile(transcript, { maxReadBytes: 7 }),
    ).resolves.toBe(content);
    await expect(
      readTranscriptFile(transcript, {
        maxReadBytes: 7,
        async afterFirstRead() {
          await appendFile(transcript, "mutation");
        },
      }),
    ).rejects.toThrow("Transcript unavailable");
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      await expect(readTranscriptFile("/etc/passwd")).rejects.toThrow(
        "Transcript unavailable",
      );
    }
  });
});

async function testRoot(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "memory-cortex-hook-test-"));
  roots.push(directory);
  await chmod(directory, 0o700);
  return directory;
}

async function installedSpool(directory: string): Promise<NodeSessionSpool> {
  const spool = new NodeSessionSpool({
    stateDirectory: directory,
    installId: "install-test",
  });
  await spool.install();
  return spool;
}

function runtime(
  profile: InstalledRuntimeConfig["profile"],
): InstalledRuntimeConfig {
  return {
    format: "memory-cortex/runtime-config",
    version: 2,
    accessDomain: "memory.example.com",
    installId: "install-test",
    endpoint: "https://memory.example.com/mcp",
    profile,
    ...(profile === "exact-only"
      ? {}
      : {
          extractionModel:
            profile === "cloud-native"
              ? "@cf/meta/llama-3.2-3b-instruct"
              : "gpt-5.4-mini",
        }),
    spaces: [
      {
        key: "space-1",
        displayName: "Primary",
        credentialKeys: {
          interactive: "credential.interactive",
          ...(profile === "exact-only"
            ? {}
            : { sessionMiner: "credential.session-miner" }),
          backup: "credential.backup",
          installAdmin: "credential.install-admin",
        },
      },
    ],
  };
}

function hook(
  event: string,
  transcriptPath: string,
  extra: Readonly<Record<string, unknown>>,
): string {
  return JSON.stringify({
    session_id: "session-one",
    transcript_path: transcriptPath,
    cwd: "/workspace",
    hook_event_name: event,
    ...extra,
  });
}

async function invoke(options: {
  readonly config: InstalledRuntimeConfig;
  readonly credentials: PersistentCredentialPort;
  readonly input: string;
  readonly fetch: typeof globalThis.fetch;
  readonly sessionSpool?: Parameters<
    typeof runNodeHookProxy
  >[0]["sessionSpool"];
  readonly onSessionQueued?: (() => void) | undefined;
  readonly now?: () => Date;
}): Promise<{ stdout: string; stderr: string }> {
  const stdout = capture();
  const stderr = capture();
  await runNodeHookProxy({
    config: options.config,
    spaceKey: "space-1",
    credentials: options.credentials,
    input: Readable.from([options.input]),
    output: stdout.stream,
    error: stderr.stream,
    fetch: options.fetch,
    ...(options.sessionSpool === undefined
      ? {}
      : { sessionSpool: options.sessionSpool }),
    ...(options.onSessionQueued === undefined
      ? {}
      : { onSessionQueued: options.onSessionQueued }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { stdout: stdout.text(), stderr: stderr.text() };
}

function capture() {
  const chunks: Buffer[] = [];
  return {
    stream: new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.from(chunk as Uint8Array));
        callback();
      },
    }),
    text: () => Buffer.concat(chunks).toString("utf8"),
  };
}

function extractionReceipt() {
  return {
    format: "memory-cortex/extraction-result",
    version: 1,
    accepted: 0,
    refusedEvidence: 0,
    refusedSecret: 0,
    ledgerRejected: 0,
  };
}

function claudeTranscript(
  user: string,
  assistant?: string,
  toolNoise?: string,
): string {
  const lines = [
    JSON.stringify({
      type: "user",
      userType: "external",
      message: { role: "user", content: user },
    }),
    ...(assistant === undefined
      ? []
      : [
          JSON.stringify({
            type: "assistant",
            message: {
              role: "assistant",
              content: [
                { type: "text", text: assistant },
                ...(toolNoise === undefined
                  ? []
                  : [{ type: "tool_use", input: toolNoise }]),
              ],
            },
          }),
        ]),
    ...(toolNoise === undefined
      ? []
      : [JSON.stringify({ type: "progress", data: toolNoise })]),
  ];
  return `${lines.join("\n")}\n`;
}
