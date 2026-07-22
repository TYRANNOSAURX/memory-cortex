import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  SourcePageSchema,
  type ConnectorClock as Clock,
  type ConnectorCursor,
  type SourcePage,
} from "@memory-cortex/connector-sdk";

import {
  approveFilesystemPreview,
  FILESYSTEM_CONNECTOR_MANIFEST,
  FilesystemConnectorError,
  LocalFilesystemConnector,
  previewFilesystemChanges,
  previewFilesystemSources,
  type FilesystemConnectorConfig,
} from "../src/index.js";

class TestClock implements Clock {
  #instant = "2026-07-18T12:00:00.000Z";

  now(): Date {
    return new Date(this.#instant);
  }

  sleep(_milliseconds: number): Promise<void> {
    return Promise.resolve();
  }

  set(instant: string): void {
    this.#instant = instant;
  }
}

const roots: string[] = [];

function activeCancellation() {
  return {
    cancelled: false,
    wait: () => new Promise<void>(() => undefined),
  } as const;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function temporaryDirectory(name = "source"): Promise<string> {
  const parent = await mkdtemp(path.join(tmpdir(), "memory-cortex-fs-"));
  roots.push(parent);
  const directory = path.join(parent, name);
  await mkdir(directory);
  return directory;
}

function baseConfig(
  root: string,
  overrides: Partial<FilesystemConnectorConfig> = {},
): FilesystemConnectorConfig {
  return {
    connectorInstanceId: "filesystem-synthetic",
    source: "local-files-synthetic",
    allowedRoots: [root],
    ...overrides,
  };
}

async function configured(
  root: string,
  overrides: Partial<FilesystemConnectorConfig> = {},
  clock: Clock = new TestClock(),
): Promise<LocalFilesystemConnector> {
  const withoutConsent = baseConfig(root, overrides);
  const preview = await previewFilesystemSources(withoutConsent);
  return new LocalFilesystemConnector({
    config: {
      ...withoutConsent,
      consent: approveFilesystemPreview(preview),
    },
    clock,
  });
}

async function collect(
  iterable: AsyncIterable<SourcePage>,
): Promise<SourcePage[]> {
  const pages: SourcePage[] = [];
  for await (const page of iterable) pages.push(page);
  return pages;
}

function finalCursor(pages: readonly SourcePage[]): ConnectorCursor {
  const page = pages.at(-1);
  if (page === undefined) throw new Error("page missing");
  return page.checkpoint.cursor;
}

describe("root-fenced filesystem connector", () => {
  it("previews only allowlisted text and denies sensitive paths before content reads", async () => {
    const root = await temporaryDirectory();
    const outside = await temporaryDirectory("outside");
    await writeFile(path.join(root, "allowed.md"), "safe text");
    await writeFile(path.join(root, ".env.md"), "SECRET=do-not-read");
    await writeFile(path.join(root, "image.png"), new Uint8Array([1, 2, 3]));
    await writeFile(path.join(outside, "outside.md"), "outside secret");
    await mkdir(path.join(root, "node_modules"));
    await writeFile(path.join(root, "node_modules", "dependency.md"), "denied");
    await symlink(outside, path.join(root, "escape"));

    const preview = await previewFilesystemSources(baseConfig(root));

    expect(preview.roots[0]).toMatchObject({
      includedFiles: 1,
      includedBytes: 9,
      samples: ["allowed.md"],
      excluded: {
        "denied-path": 2,
        "unsupported-extension": 1,
        symlink: 1,
      },
    });
    expect(JSON.stringify(preview)).not.toContain("do-not-read");
    expect(Object.isFrozen(preview)).toBe(true);
    expect(Object.isFrozen(preview.roots)).toBe(true);

    const connector = await configured(root);
    const pages = await collect(connector.poll(null));
    expect(pages.flatMap((page) => page.events)).toHaveLength(1);
    expect(JSON.stringify(pages)).toContain("safe text");
    expect(JSON.stringify(pages)).not.toContain("do-not-read");
    expect(JSON.stringify(pages)).not.toContain("outside secret");
  });

  it("requires explicit approval of the exact canonical-root read policy", async () => {
    const root = await temporaryDirectory();
    await writeFile(path.join(root, "note.md"), "hello");
    const noConsent = new LocalFilesystemConnector({
      config: baseConfig(root),
      clock: new TestClock(),
    });
    await expect(
      noConsent.authenticate({ cancellation: activeCancellation() }),
    ).rejects.toMatchObject({
      code: "permission-denied",
      detail: "consent-required",
    });

    const preview = await previewFilesystemSources(baseConfig(root));
    const approved = new LocalFilesystemConnector({
      config: {
        ...baseConfig(root),
        extensions: [".txt"],
        consent: approveFilesystemPreview(preview),
      },
      clock: new TestClock(),
    });
    await expect(collect(approved.poll(null))).rejects.toMatchObject({
      code: "permission-denied",
      detail: "consent-required",
    });
  });

  it("emits valid initial, modified, and deleted events with content hashes", async () => {
    const root = await temporaryDirectory();
    await writeFile(path.join(root, "note.md"), "version one");
    const connector = await configured(root);

    const initial = await collect(connector.poll(null));
    expect(initial).toHaveLength(1);
    expect(SourcePageSchema.safeParse(initial[0]).success).toBe(true);
    expect(initial[0]?.events[0]).toMatchObject({
      type: "upsert",
      document: {
        source: "local-files-synthetic",
        subject: "note.md",
        body: "version one",
        metadata: { relativePath: "note.md", extension: ".md" },
      },
    });
    const externalId =
      initial[0]?.events[0]?.type === "upsert"
        ? initial[0].events[0].document.external_id
        : "";

    await writeFile(path.join(root, "note.md"), "version two");
    const modified = await collect(connector.poll(finalCursor(initial)));
    expect(modified[0]?.events).toHaveLength(1);
    expect(modified[0]?.events[0]).toMatchObject({
      type: "upsert",
      document: { external_id: externalId, body: "version two" },
    });

    await rm(path.join(root, "note.md"));
    await writeFile(path.join(root, "other.md"), "keeps root mounted");
    const deleted = await collect(connector.poll(finalCursor(modified)));
    expect(deleted.flatMap((page) => page.events)).toContainEqual(
      expect.objectContaining({ type: "delete", external_id: externalId }),
    );
  });

  it("advances only the snapshot represented by each committed page", async () => {
    const root = await temporaryDirectory();
    for (const name of ["a.md", "b.md", "c.md"]) {
      await writeFile(path.join(root, name), name);
    }
    const clock = new TestClock();
    const connector = await configured(root, { maxEventsPerPage: 2 }, clock);
    const iterator = connector.poll(null)[Symbol.asyncIterator]();
    const firstResult = await iterator.next();
    expect(firstResult.done).toBe(false);
    await iterator.return?.();
    const first = firstResult.value as SourcePage;
    expect(first.events).toHaveLength(2);

    clock.set("2046-07-18T12:00:00.000Z");
    const replayed = await collect(connector.poll(null));
    expect(replayed[0]).toEqual(first);

    const resumed = await collect(connector.poll(first.checkpoint.cursor));
    expect(resumed.flatMap((page) => page.events)).toHaveLength(1);
    expect(resumed[0]?.events[0]).toMatchObject({
      type: "upsert",
      document: { subject: "c.md" },
    });
  });

  it("detects a rename only when the content identity is unique and keeps the pair atomic", async () => {
    const root = await temporaryDirectory();
    await writeFile(path.join(root, "before.md"), "unique content");
    const connector = await configured(root, { maxEventsPerPage: 2 });
    const initial = await collect(connector.poll(null));
    await rename(path.join(root, "before.md"), path.join(root, "after.md"));

    const renamed = await collect(connector.poll(finalCursor(initial)));
    expect(renamed).toHaveLength(1);
    expect(renamed[0]?.events).toHaveLength(2);
    expect(renamed[0]?.events[0]?.type).toBe("delete");
    expect(renamed[0]?.events[1]).toMatchObject({
      type: "upsert",
      document: {
        subject: "after.md",
        metadata: { renamedFrom: "before.md" },
      },
    });
  });

  it("does not claim rename provenance for duplicate content", async () => {
    const root = await temporaryDirectory();
    await writeFile(path.join(root, "one.md"), "duplicate");
    await writeFile(path.join(root, "two.md"), "duplicate");
    const connector = await configured(root);
    const initial = await collect(connector.poll(null));
    await rename(path.join(root, "one.md"), path.join(root, "three.md"));
    const changed = await collect(connector.poll(finalCursor(initial)));
    const upsert = changed
      .flatMap((page) => page.events)
      .find((event) => event.type === "upsert");
    expect(upsert?.type).toBe("upsert");
    if (upsert?.type === "upsert") {
      expect(upsert.document.metadata).not.toHaveProperty("renamedFrom");
    }
  });

  it("trips on a formerly populated root becoming empty", async () => {
    const root = await temporaryDirectory();
    await writeFile(path.join(root, "note.md"), "present");
    const connector = await configured(root);
    const initial = await collect(connector.poll(null));
    await rm(path.join(root, "note.md"));
    await expect(
      collect(connector.poll(finalCursor(initial))),
    ).rejects.toMatchObject({
      code: "provider-unavailable",
      detail: "delete-circuit-breaker",
      retryable: true,
    });
  });

  it("trips on unexpectedly large delete and rewrite waves before yielding", async () => {
    const deleteRoot = await temporaryDirectory("deletes");
    for (const name of ["a.md", "b.md", "c.md", "d.md"]) {
      await writeFile(path.join(deleteRoot, name), name);
    }
    const deleteConnector = await configured(deleteRoot, {
      circuitBreakerMinimumFiles: 4,
      maxDeleteFraction: 0.25,
    });
    const deleteInitial = await collect(deleteConnector.poll(null));
    await rm(path.join(deleteRoot, "a.md"));
    await rm(path.join(deleteRoot, "b.md"));
    await expect(
      collect(deleteConnector.poll(finalCursor(deleteInitial))),
    ).rejects.toMatchObject({
      code: "response-too-large",
      detail: "delete-circuit-breaker",
    });

    const rewriteRoot = await temporaryDirectory("rewrites");
    for (const name of ["a.md", "b.md", "c.md", "d.md"]) {
      await writeFile(path.join(rewriteRoot, name), name);
    }
    const rewriteConnector = await configured(rewriteRoot, {
      circuitBreakerMinimumFiles: 4,
      maxRewriteFraction: 0.25,
    });
    const rewriteInitial = await collect(rewriteConnector.poll(null));
    await writeFile(path.join(rewriteRoot, "a.md"), "changed a");
    await writeFile(path.join(rewriteRoot, "b.md"), "changed b");
    await expect(
      collect(rewriteConnector.poll(finalCursor(rewriteInitial))),
    ).rejects.toMatchObject({
      code: "response-too-large",
      detail: "rewrite-circuit-breaker",
    });
  });

  it("binds one circuit-breaker bypass to an exact content-free target snapshot", async () => {
    const root = await temporaryDirectory("approved-change");
    for (const name of ["a.md", "b.md", "c.md", "d.md"]) {
      await writeFile(path.join(root, name), `original ${name}`);
    }
    const raw = baseConfig(root, {
      circuitBreakerMinimumFiles: 4,
      maxRewriteFraction: 0.25,
    });
    const consent = approveFilesystemPreview(
      await previewFilesystemSources(raw),
    );
    const config = { ...raw, consent };
    const initialConnector = new LocalFilesystemConnector({
      config,
      clock: new TestClock(),
    });
    const initial = await collect(initialConnector.poll(null));
    const cursor = finalCursor(initial);
    await writeFile(path.join(root, "a.md"), "changed a");
    await writeFile(path.join(root, "b.md"), "changed b");

    const hidden = await previewFilesystemChanges(config, cursor);
    expect(hidden).toMatchObject({
      requiresApproval: true,
      reasons: ["rewrite-circuit-breaker"],
      counts: { beforeFiles: 4, afterFiles: 4, rewrittenFiles: 2 },
    });
    expect(hidden).not.toHaveProperty("pathSamples");
    expect(JSON.stringify(hidden)).not.toContain("a.md");

    const explicit = await previewFilesystemChanges(config, cursor, {
      includePathSamples: true,
      maxPathSamples: 1,
    });
    expect(explicit.proposalDigest).toBe(hidden.proposalDigest);
    expect(explicit.targetSnapshotDigest).toBe(hidden.targetSnapshotDigest);
    expect(explicit.pathSamples?.rewritten).toEqual(["0:a.md"]);

    await writeFile(path.join(root, "c.md"), "changed after preview");
    const staleApproval = new LocalFilesystemConnector({
      config,
      clock: new TestClock(),
      approvedChange: {
        approved: true,
        targetSnapshotDigest: hidden.targetSnapshotDigest,
      },
    });
    await expect(collect(staleApproval.poll(cursor))).rejects.toMatchObject({
      code: "response-invalid",
      detail: "change-approval-mismatch",
    });

    const current = await previewFilesystemChanges(config, cursor);
    expect(current.targetSnapshotDigest).not.toBe(hidden.targetSnapshotDigest);
    const approved = new LocalFilesystemConnector({
      config,
      clock: new TestClock(),
      approvedChange: {
        approved: true,
        targetSnapshotDigest: current.targetSnapshotDigest,
      },
    });
    const committed = await collect(approved.poll(cursor));
    expect(committed.flatMap((page) => page.events)).toHaveLength(3);
  });

  it("rejects missing roots, nested roots, traversal cursors, and oversized files", async () => {
    const root = await temporaryDirectory();
    const nested = path.join(root, "nested");
    await mkdir(nested);
    await expect(
      previewFilesystemSources(
        baseConfig(root, { allowedRoots: [root, nested] }),
      ),
    ).rejects.toBeInstanceOf(FilesystemConnectorError);
    const rootAlias = path.join(path.dirname(root), "root-alias");
    await symlink(path.parse(root).root, rootAlias);
    await expect(
      previewFilesystemSources(baseConfig(rootAlias)),
    ).rejects.toMatchObject({ code: "configuration-invalid" });
    expect(
      () =>
        new LocalFilesystemConnector({
          config: baseConfig("relative/path"),
          clock: new TestClock(),
        }),
    ).toThrow(FilesystemConnectorError);

    await writeFile(path.join(root, "huge.md"), "12345");
    const preview = await previewFilesystemSources(
      baseConfig(root, { maxFileBytes: 4 }),
    );
    expect(preview.roots[0]).toMatchObject({
      includedFiles: 0,
      excluded: { "size-limit": 1 },
    });

    await writeFile(path.join(root, "safe.md"), "safe");
    const connector = await configured(root);
    const initial = await collect(connector.poll(null));
    const cursor = structuredClone(finalCursor(initial));
    const position = cursor.position as Record<string, unknown>;
    const files = position["files"] as Record<string, unknown>[];
    if (files[0] !== undefined) files[0]["relativePath"] = "../escape.md";
    await expect(collect(connector.poll(cursor))).rejects.toMatchObject({
      code: "cursor-invalid",
    });

    await rm(root, { recursive: true });
    await expect(
      collect(connector.poll(finalCursor(initial))),
    ).rejects.toMatchObject({
      code: "provider-unavailable",
      detail: "root-unavailable",
    });
  });

  it("skips directory and file symlinks without following an escape", async () => {
    const root = await temporaryDirectory();
    const outside = await temporaryDirectory("private");
    await writeFile(path.join(outside, "secret.md"), "outside secret");
    await symlink(
      path.join(outside, "secret.md"),
      path.join(root, "file-link.md"),
    );
    await symlink(outside, path.join(root, "directory-link"));
    await writeFile(path.join(root, "inside.md"), "inside");
    const connector = await configured(root);

    const pages = await collect(connector.poll(null));
    expect(pages.flatMap((page) => page.events)).toHaveLength(1);
    expect(JSON.stringify(pages)).toContain("inside");
    expect(JSON.stringify(pages)).not.toContain("outside secret");
  });

  it("rejects binary content disguised with an allowlisted text extension", async () => {
    const root = await temporaryDirectory();
    await writeFile(
      path.join(root, "disguised.md"),
      new Uint8Array([0xff, 0xfe]),
    );
    const connector = await configured(root);
    await expect(collect(connector.poll(null))).rejects.toMatchObject({
      code: "response-invalid",
      retryable: false,
    });
  });

  it("exposes a stable package type, instance identity, and strict SDK manifest", async () => {
    const root = await temporaryDirectory();
    await writeFile(path.join(root, "note.md"), "safe text");
    const connector = await configured(root);

    expect(connector.connectorType).toBe("memory-cortex.filesystem");
    expect(connector.instanceId).toBe("filesystem-synthetic");
    expect(connector.manifest).toMatchObject({
      manifestVersion: 1,
      connectorType: "memory-cortex.filesystem",
      sdkCompatibility: { minimum: "1.0.0", maximumExclusive: "2.0.0" },
      configuration: {
        schemaVersion: 1,
        jsonSchema: { type: "object", additionalProperties: false },
      },
    });
    expect(
      connector.manifest.configuration.jsonSchema["properties"],
    ).not.toHaveProperty("connectorInstanceId");
  });

  it("keeps the public schema rejection corpus aligned with the runtime parser", async () => {
    const root = await temporaryDirectory();
    const valid = baseConfig(root);
    const corpus: Array<{
      readonly accepted: boolean;
      readonly config: unknown;
      readonly name: string;
    }> = [
      { name: "valid", accepted: true, config: valid },
      {
        name: "case-normalized extension",
        accepted: true,
        config: { ...valid, extensions: [".MD"] },
      },
      {
        name: "unsafe source",
        accepted: false,
        config: { ...valid, source: "unsafe source" },
      },
      {
        name: "relative root",
        accepted: false,
        config: { ...valid, allowedRoots: ["relative"] },
      },
      {
        name: "root-like dot segment",
        accepted: false,
        config: { ...valid, allowedRoots: ["/workspace/.."] },
      },
      {
        name: "root-like duplicate separator",
        accepted: false,
        config: { ...valid, allowedRoots: ["//"] },
      },
      {
        name: "duplicate root",
        accepted: false,
        config: { ...valid, allowedRoots: [root, root] },
      },
      {
        name: "unsupported extension",
        accepted: false,
        config: { ...valid, extensions: [".exe"] },
      },
      {
        name: "path separator in denied segment",
        accepted: false,
        config: { ...valid, deniedPathSegments: ["unsafe/path"] },
      },
      {
        name: "denied path segment maximum after defaults",
        accepted: false,
        config: { ...valid, deniedPathSegments: Array(252).fill("safe") },
      },
      {
        name: "denied file name maximum after defaults",
        accepted: false,
        config: { ...valid, deniedFileNames: Array(249).fill("safe") },
      },
      {
        name: "file byte maximum",
        accepted: false,
        config: { ...valid, maxFileBytes: 20_000_001 },
      },
      {
        name: "non-boolean initially-empty opt in",
        accepted: false,
        config: { ...valid, allowInitiallyEmptyRoots: "yes" },
      },
      {
        name: "file count maximum",
        accepted: false,
        config: { ...valid, maxFiles: 1_000_001 },
      },
      {
        name: "total byte maximum",
        accepted: false,
        config: { ...valid, maxTotalBytes: 10_000_000_001 },
      },
      {
        name: "page maximum",
        accepted: false,
        config: { ...valid, maxEventsPerPage: 1_001 },
      },
      {
        name: "circuit-breaker maximum",
        accepted: false,
        config: { ...valid, circuitBreakerMinimumFiles: 100_001 },
      },
    ];
    const schema = FILESYSTEM_CONNECTOR_MANIFEST.configuration.jsonSchema;

    for (const entry of corpus) {
      const publicConfig = { ...(entry.config as Record<string, unknown>) };
      delete publicConfig["connectorInstanceId"];
      expect(schemaAccepts(publicConfig, schema), entry.name).toBe(
        entry.accepted,
      );
      expect(
        runtimeAcceptsFilesystemConfig(entry.config),
        `${entry.name} runtime`,
      ).toBe(entry.accepted);
    }
  });

  it("stops before authentication or polling when its public context is cancelled", async () => {
    const root = await temporaryDirectory();
    await writeFile(path.join(root, "note.md"), "safe text");
    const connector = await configured(root);
    const cancellation = {
      cancelled: true,
      wait: async () => undefined,
    } as const;

    await expect(
      connector.authenticate({ cancellation }),
    ).rejects.toMatchObject({ code: "cancelled", retryable: false });
    await expect(
      collect(connector.poll(null, { cancellation })),
    ).rejects.toMatchObject({
      code: "cancelled",
      retryable: false,
    });
  });

  it("stops during enumeration when cancellation arrives mid-scan", async () => {
    const root = await temporaryDirectory();
    for (let index = 0; index < 40; index += 1) {
      await writeFile(
        path.join(root, `${String(index).padStart(2, "0")}.md`),
        "safe",
      );
    }
    const connector = await configured(root);
    let checks = 0;
    const cancellation = {
      get cancelled() {
        checks += 1;
        return checks >= 25;
      },
      wait: () => new Promise<void>(() => undefined),
    };

    await expect(
      collect(connector.poll(null, { cancellation })),
    ).rejects.toMatchObject({ code: "cancelled", retryable: false });
    expect(checks).toBeGreaterThanOrEqual(25);
  });
});

function runtimeAcceptsFilesystemConfig(value: unknown): boolean {
  try {
    new LocalFilesystemConnector({
      config: value as FilesystemConnectorConfig,
      clock: new TestClock(),
    });
    return true;
  } catch {
    return false;
  }
}

function schemaAccepts(value: unknown, schema: unknown): boolean {
  if (!isPlainRecord(schema)) return true;
  if ("const" in schema && !Object.is(value, schema["const"])) return false;
  if (
    Array.isArray(schema["enum"]) &&
    !schema["enum"].some((candidate) => Object.is(candidate, value))
  ) {
    return false;
  }
  const type = schema["type"];
  if (type === "object") {
    if (!isPlainRecord(value)) return false;
    const properties = isPlainRecord(schema["properties"])
      ? schema["properties"]
      : {};
    const required = Array.isArray(schema["required"])
      ? schema["required"]
      : [];
    if (
      required.some(
        (key) => typeof key !== "string" || !Object.hasOwn(value, key),
      )
    ) {
      return false;
    }
    if (
      schema["additionalProperties"] === false &&
      Object.keys(value).some((key) => !Object.hasOwn(properties, key))
    ) {
      return false;
    }
    return Object.entries(value).every(([key, child]) =>
      Object.hasOwn(properties, key)
        ? schemaAccepts(child, properties[key])
        : true,
    );
  }
  if (type === "array") {
    if (!Array.isArray(value)) return false;
    if (
      !withinSchemaBound(value.length, schema["minItems"], schema["maxItems"])
    ) {
      return false;
    }
    if (
      schema["uniqueItems"] === true &&
      new Set(value.map((item) => JSON.stringify(item))).size !== value.length
    ) {
      return false;
    }
    return value.every((item) => schemaAccepts(item, schema["items"]));
  }
  if (type === "string") {
    if (typeof value !== "string") return false;
    if (
      !withinSchemaBound(value.length, schema["minLength"], schema["maxLength"])
    ) {
      return false;
    }
    return (
      typeof schema["pattern"] !== "string" ||
      new RegExp(schema["pattern"], "u").test(value)
    );
  }
  if (type === "integer") {
    return (
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      withinSchemaBound(value, schema["minimum"], schema["maximum"])
    );
  }
  if (type === "number") {
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      !withinSchemaBound(value, schema["minimum"], schema["maximum"])
    ) {
      return false;
    }
    return (
      typeof schema["exclusiveMinimum"] !== "number" ||
      value > schema["exclusiveMinimum"]
    );
  }
  if (type === "boolean") return typeof value === "boolean";
  return true;
}

function withinSchemaBound(
  value: number,
  minimum: unknown,
  maximum: unknown,
): boolean {
  return (
    (typeof minimum !== "number" || value >= minimum) &&
    (typeof maximum !== "number" || value <= maximum)
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
