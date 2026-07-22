import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import {
  applyLegacySessionRequeue,
  executeLegacySessionRequeueCommand,
  preflightLegacySessionRequeue,
} from "../src/legacy-session-requeue.js";
import type { InstalledLocalRuntimeConfig } from "../src/local-runtime-config.js";

const roots: string[] = [];
const CREATED_AT = 2_065_001_234;

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

describe("legacy session requeue", () => {
  it("preflights metadata only and accounts for every source row", async () => {
    const fixture = await testFixture();
    const ids = Array.from({ length: 7 }, (_, index) => sessionId(index + 1));
    ids[5] = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const eligible = await transcript(
      fixture.projects,
      "project-a",
      ids[0] as string,
      "eligible source text",
    );
    const oversized = await transcript(
      fixture.projects,
      "project-a",
      ids[3] as string,
      "",
    );
    await truncate(oversized, 16 * 1024 * 1024 + 1);
    const unsafe = await transcript(
      fixture.projects,
      "project-a",
      ids[4] as string,
      "unsafe source text",
    );
    await chmod(unsafe, 0o644);
    const deferred = await transcript(
      fixture.projects,
      "project-b",
      ids[5] as string,
      "deferred source text",
    );
    await writeSource(fixture.source, [
      row(ids[0] as string, eligible),
      row(
        ids[1] as string,
        join(fixture.projects, "project-a", `${ids[1]}.jsonl`),
      ),
      row(ids[2] as string, undefined, { payload: "{" }),
      row(ids[3] as string, oversized),
      row(ids[4] as string, unsafe),
      row(ids[5] as string, deferred, { deferMining: 1 }),
      row(ids[5]!.toUpperCase(), deferred, {
        contentKey: `session:${ids[5]!.toUpperCase()}`,
        deferMining: 1,
      }),
      row(ids[6] as string, undefined, { status: "done" }),
    ]);
    const sourceBytes = await readFile(fixture.source);
    const sourceMetadata = await lstat(fixture.source, { bigint: true });

    const result = await preflightLegacySessionRequeue({
      sourceDatabasePath: fixture.source,
      targetConfig: fixture.config,
      targetInstallId: fixture.config.installId,
      targetSpaceKey: "space-1",
      allowedRoots: [fixture.projects],
    });

    expect(result).toMatchObject({
      activeDataModified: false,
      target: { installId: "target-install", spaceKey: "space-1" },
      counts: {
        sourceRows: 8,
        nonterminalRows: 7,
        terminalRows: 1,
        eligible: 2,
        deferredEligible: 1,
        invalidPayload: 1,
        duplicateSession: 1,
        missing: 1,
        oversized: 1,
        unsafe: 1,
      },
    });
    expect(result.approvalDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(result.exclusionDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(await readFile(fixture.source)).toEqual(sourceBytes);
    const sourceAfter = await lstat(fixture.source, { bigint: true });
    for (const field of [
      "dev",
      "ino",
      "size",
      "mode",
      "uid",
      "nlink",
      "mtimeNs",
      "ctimeNs",
    ] as const) {
      expect(sourceAfter[field]).toBe(sourceMetadata[field]);
    }
    await expect(lstat(`${fixture.source}-wal`)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(lstat(`${fixture.source}-shm`)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(
      () =>
        new DatabaseSync(join(fixture.data, "cortex.sqlite"), {
          readOnly: true,
        }),
    ).toThrow();
  });

  it("requires the exact approval and replays idempotently into the local hook spool", async () => {
    const fixture = await testFixture();
    const id = sessionId(20);
    const path = await transcript(
      fixture.projects,
      "project-a",
      id,
      "bounded migration fact",
    );
    await writeSource(fixture.source, [row(id, path)]);
    const options = {
      sourceDatabasePath: fixture.source,
      targetConfig: fixture.config,
      targetInstallId: fixture.config.installId,
      targetSpaceKey: "space-1",
      allowedRoots: [fixture.projects],
    } as const;
    const preview = await preflightLegacySessionRequeue(options);

    await expect(
      applyLegacySessionRequeue({
        ...options,
        approvalDigest: "0".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "session-requeue-consent-drift" });
    expect(
      () =>
        new DatabaseSync(join(fixture.data, "cortex.sqlite"), {
          readOnly: true,
        }),
    ).toThrow();

    await expect(
      applyLegacySessionRequeue({
        ...options,
        approvalDigest: preview.approvalDigest,
      }),
    ).resolves.toMatchObject({ created: 1, duplicate: 0, refused: 0 });
    await expect(
      applyLegacySessionRequeue({
        ...options,
        approvalDigest: preview.approvalDigest,
      }),
    ).resolves.toMatchObject({ created: 0, duplicate: 1, refused: 0 });

    const database = new DatabaseSync(join(fixture.data, "cortex.sqlite"));
    try {
      const rows = database
        .prepare(
          `SELECT spool_id, source_text, observed_at, status
           FROM local_hook_spool`,
        )
        .all() as Record<string, unknown>[];
      expect(rows).toHaveLength(1);
      expect(rows[0]?.["spool_id"]).toMatch(/^sha256:[a-f0-9]{64}$/u);
      expect(rows[0]?.["source_text"]).toContain("bounded migration fact");
      expect(rows[0]?.["status"]).toBe("pending");
      const stored = JSON.stringify(rows[0]);
      expect(stored).not.toContain(id);
      expect(stored).not.toContain(path);
    } finally {
      database.close();
    }
  });

  it("emits only content-free counts and fixed failures from the command surface", async () => {
    const fixture = await testFixture();
    const id = sessionId(30);
    const privateText = "private transcript canary never printed";
    const path = await transcript(
      fixture.projects,
      "project-a",
      id,
      privateText,
    );
    await writeSource(fixture.source, [row(id, path)]);
    const dependencies = {
      async loadTargetConfig(installId: string) {
        return installId === fixture.config.installId ? fixture.config : null;
      },
      async verifyTargetInstalled() {
        return true;
      },
      async withTargetLock<T>(_installId: string, operation: () => Promise<T>) {
        return operation();
      },
    };
    const argv = [
      "session-requeue",
      "preflight",
      "--from",
      fixture.source,
      "--install-id",
      fixture.config.installId,
      "--space",
      "space-1",
      "--root",
      fixture.projects,
    ];
    const result = await executeLegacySessionRequeueCommand(argv, dependencies);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain(fixture.source);
    expect(result.stdout).not.toContain(fixture.projects);
    expect(result.stdout).not.toContain(path);
    expect(result.stdout).not.toContain(id);
    expect(result.stdout).not.toContain(privateText);
    const parsed = JSON.parse(result.stdout) as {
      approvalDigest: string;
    };

    const apply = await executeLegacySessionRequeueCommand(
      [
        ...argv.slice(0, 1),
        "apply",
        ...argv.slice(2),
        "--approve",
        parsed.approvalDigest,
      ],
      dependencies,
    );
    expect(apply).toMatchObject({ exitCode: 0, stderr: "" });
    expect(apply.stdout).not.toContain(fixture.source);
    expect(apply.stdout).not.toContain(path);
    expect(apply.stdout).not.toContain(privateText);

    const failed = await executeLegacySessionRequeueCommand(
      ["session-requeue", "preflight", "--from", fixture.source],
      dependencies,
    );
    expect(failed).toEqual({
      exitCode: 1,
      stdout:
        '{"ok":false,"command":"session-requeue","code":"session-requeue-command-invalid"}\n',
      stderr: "",
    });
  });

  it("reloads and revalidates the target only after acquiring the apply lock", async () => {
    const fixture = await testFixture();
    const id = sessionId(40);
    const path = await transcript(
      fixture.projects,
      "project-a",
      id,
      "lock-bound source text",
    );
    await writeSource(fixture.source, [row(id, path)]);
    const rebound: InstalledLocalRuntimeConfig = Object.freeze({
      ...fixture.config,
      extraction: Object.freeze({
        provider: "codex-cli" as const,
        model: "replacement-model",
        reasoningEffort: "low" as const,
      }),
    });
    let current = fixture.config;
    let lockHeld = false;
    const loadStates: boolean[] = [];
    const dependencies = {
      async loadTargetConfig() {
        loadStates.push(lockHeld);
        return current;
      },
      async verifyTargetInstalled() {
        return true;
      },
      async withTargetLock<T>(_installId: string, operation: () => Promise<T>) {
        current = rebound;
        lockHeld = true;
        try {
          return await operation();
        } finally {
          lockHeld = false;
        }
      },
    };
    const base = [
      "session-requeue",
      "preflight",
      "--from",
      fixture.source,
      "--install-id",
      fixture.config.installId,
      "--space",
      "space-1",
      "--root",
      fixture.projects,
    ] as const;
    const preview = await executeLegacySessionRequeueCommand(
      base,
      dependencies,
    );
    const approvalDigest = (
      JSON.parse(preview.stdout) as { approvalDigest: string }
    ).approvalDigest;
    const applied = await executeLegacySessionRequeueCommand(
      [
        ...base.slice(0, 1),
        "apply",
        ...base.slice(2),
        "--approve",
        approvalDigest,
      ],
      dependencies,
    );

    expect(loadStates).toEqual([false, true]);
    expect(applied).toMatchObject({ exitCode: 1, stderr: "" });
    expect(JSON.parse(applied.stdout)).toMatchObject({
      code: "session-requeue-consent-drift",
    });
    expect(
      () =>
        new DatabaseSync(join(fixture.data, "cortex.sqlite"), {
          readOnly: true,
        }),
    ).toThrow();
  });

  it("refuses an uninstalled target before apply and classifies target errors", async () => {
    const fixture = await testFixture();
    const id = sessionId(50);
    const path = await transcript(
      fixture.projects,
      "project-a",
      id,
      "installed-target source text",
    );
    await writeSource(fixture.source, [row(id, path)]);
    let installed = true;
    const dependencies = {
      async loadTargetConfig() {
        return fixture.config;
      },
      async verifyTargetInstalled() {
        return installed;
      },
      async withTargetLock<T>(_installId: string, operation: () => Promise<T>) {
        return operation();
      },
    };
    const base = [
      "session-requeue",
      "preflight",
      "--from",
      fixture.source,
      "--install-id",
      fixture.config.installId,
      "--space",
      "space-1",
      "--root",
      fixture.projects,
    ] as const;
    const preview = await executeLegacySessionRequeueCommand(
      base,
      dependencies,
    );
    const approvalDigest = (
      JSON.parse(preview.stdout) as { approvalDigest: string }
    ).approvalDigest;
    installed = false;
    const applied = await executeLegacySessionRequeueCommand(
      [
        ...base.slice(0, 1),
        "apply",
        ...base.slice(2),
        "--approve",
        approvalDigest,
      ],
      dependencies,
    );
    expect(JSON.parse(applied.stdout)).toMatchObject({
      code: "session-requeue-target-invalid",
    });
    expect(
      () =>
        new DatabaseSync(join(fixture.data, "cortex.sqlite"), {
          readOnly: true,
        }),
    ).toThrow();

    installed = true;
    const wrongSpace = await executeLegacySessionRequeueCommand(
      base.map((value) => (value === "space-1" ? "space-missing" : value)),
      dependencies,
    );
    expect(JSON.parse(wrongSpace.stdout)).toMatchObject({
      code: "session-requeue-target-invalid",
    });
  });

  it("rejects a source database that is also the target database", async () => {
    const fixture = await testFixture();
    const id = sessionId(60);
    const path = await transcript(
      fixture.projects,
      "project-a",
      id,
      "aliased source text",
    );
    const aliased = join(fixture.data, "cortex.sqlite");
    await writeSource(aliased, [row(id, path)]);

    await expect(
      preflightLegacySessionRequeue({
        sourceDatabasePath: aliased,
        targetConfig: fixture.config,
        targetInstallId: fixture.config.installId,
        targetSpaceKey: "space-1",
        allowedRoots: [fixture.projects],
      }),
    ).rejects.toMatchObject({ code: "session-requeue-target-invalid" });
    const database = new DatabaseSync(aliased, { readOnly: true });
    try {
      const table = database
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'table' AND name = 'local_hook_spool'`,
        )
        .get();
      expect(table).toBeUndefined();
    } finally {
      database.close();
    }
  });

  it("refuses a source path swap while holding the verified descriptor", async () => {
    const fixture = await testFixture();
    const id = sessionId(70);
    const path = await transcript(
      fixture.projects,
      "project-a",
      id,
      "descriptor-bound source text",
    );
    await writeSource(fixture.source, [row(id, path)]);
    const replacement = join(fixture.root, "replacement.db");
    const held = join(fixture.root, "held.db");
    await writeSource(replacement, []);

    await expect(
      preflightLegacySessionRequeue({
        sourceDatabasePath: fixture.source,
        targetConfig: fixture.config,
        targetInstallId: fixture.config.installId,
        targetSpaceKey: "space-1",
        allowedRoots: [fixture.projects],
        sourceReadHooks: {
          async afterDescriptorOpened() {
            await rename(fixture.source, held);
            await rename(replacement, fixture.source);
          },
          async afterSnapshotCopied() {
            await rename(fixture.source, replacement);
            await rename(held, fixture.source);
          },
        },
      }),
    ).rejects.toMatchObject({ code: "session-requeue-source-invalid" });
    expect(
      () =>
        new DatabaseSync(join(fixture.data, "cortex.sqlite"), {
          readOnly: true,
        }),
    ).toThrow();
  });
});

interface SourceRow {
  readonly sessionId: string;
  readonly transcriptPath?: string | undefined;
  readonly contentKey: string;
  readonly status: "done" | "failed" | "pending" | "processing";
  readonly deferMining: 0 | 1;
  readonly payload?: string | undefined;
}

function row(
  sessionIdValue: string,
  transcriptPath: string | undefined,
  overrides: Partial<SourceRow> = {},
): SourceRow {
  return {
    sessionId: sessionIdValue,
    ...(transcriptPath === undefined ? {} : { transcriptPath }),
    contentKey: `session:${sessionIdValue}`,
    status: "pending",
    deferMining: 0,
    ...overrides,
  };
}

async function writeSource(
  path: string,
  rows: readonly SourceRow[],
): Promise<void> {
  const database = new DatabaseSync(path);
  try {
    database.exec("PRAGMA journal_mode = WAL;");
    database.exec(`
      CREATE TABLE session_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content_key TEXT NOT NULL UNIQUE,
        generation INTEGER NOT NULL DEFAULT 1,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        defer_mining INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        not_before INTEGER NOT NULL DEFAULT 0,
        claimed_at INTEGER,
        lease_until INTEGER,
        claimant TEXT,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        done_at INTEGER
      );
    `);
    const insert = database.prepare(
      `INSERT INTO session_queue(
         content_key, generation, payload, status, defer_mining, attempts,
         not_before, claimed_at, lease_until, claimant, last_error,
         created_at, updated_at, done_at
       ) VALUES (?, 1, ?, ?, ?, 0, 0, NULL, NULL, NULL, NULL, ?, ?, ?)`,
    );
    rows.forEach((item, index) => {
      const payload =
        item.payload ??
        JSON.stringify({
          session_id: item.sessionId,
          ...(item.transcriptPath === undefined
            ? {}
            : { transcript_path: item.transcriptPath }),
          cwd: "/workspace/example",
        });
      insert.run(
        item.contentKey,
        payload,
        item.status,
        item.deferMining,
        CREATED_AT + index,
        CREATED_AT + index,
        item.status === "done" ? CREATED_AT + index : null,
      );
    });
  } finally {
    database.close();
  }
  await chmod(path, 0o600);
}

async function transcript(
  projects: string,
  project: string,
  id: string,
  text: string,
): Promise<string> {
  const directory = join(projects, project);
  await mkdir(directory, { mode: 0o700, recursive: true });
  const path = join(directory, `${id.toLowerCase()}.jsonl`);
  const line = JSON.stringify({
    type: "user",
    userType: "external",
    message: { role: "user", content: text },
  });
  await writeFile(path, `${line}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

async function testFixture(): Promise<{
  readonly root: string;
  readonly projects: string;
  readonly data: string;
  readonly source: string;
  readonly config: InstalledLocalRuntimeConfig;
}> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-session-requeue-"));
  roots.push(root);
  await chmod(root, 0o700);
  const projects = join(root, "projects");
  const data = join(root, "target-data");
  await Promise.all([
    mkdir(projects, { mode: 0o700 }),
    mkdir(data, { mode: 0o700 }),
  ]);
  const source = join(root, "source.db");
  const config: InstalledLocalRuntimeConfig = Object.freeze({
    format: "memory-cortex/local-runtime-config",
    version: 1,
    installId: "target-install",
    profile: "codex-hybrid",
    dataRoot: data,
    createdAt: "2035-01-02T03:04:05.000Z",
    spaces: Object.freeze([
      Object.freeze({
        key: "space-1",
        displayName: "Example",
        spaceId: `spc-v1:${"a".repeat(64)}`,
      }),
    ]),
    clients: Object.freeze(["generic-mcp"] as const),
    embedding: Object.freeze({
      provider: "ollama",
      baseUrl: "http://127.0.0.1:11434/",
      model: "example-embedding",
      dimensions: 3,
      generation: 1,
    }),
    extraction: Object.freeze({
      provider: "codex-cli",
      model: "example-model",
      reasoningEffort: "low",
    }),
    transcriptRoots: Object.freeze([projects]),
    folders: Object.freeze([]),
  });
  return { root, projects, data, source, config };
}

function sessionId(seed: number): string {
  return `00000000-0000-4000-8000-${seed.toString().padStart(12, "0")}`;
}
