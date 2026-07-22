import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const workspace = resolve(import.meta.dirname, "../..");
const sdkRoot = join(workspace, "packages", "connector-sdk");
const publicExportSnapshot = JSON.parse(
  await readFile(join(sdkRoot, "api", "public-exports.json"), "utf8"),
);
const publicTypeSnapshot = JSON.parse(
  await readFile(join(sdkRoot, "api", "public-types.sha256.json"), "utf8"),
);
const templateRoot = join(workspace, "examples", "connector-template");
const temporary = await mkdtemp(join(tmpdir(), "memory-cortex-connector-sdk-"));
const packDirectory = join(temporary, "pack");
const authorDirectory = join(temporary, "outside-author");
const consumerDirectory = join(temporary, "package-consumer");

try {
  await Promise.all([
    mkdir(packDirectory, { recursive: true }),
    mkdir(consumerDirectory, { recursive: true }),
    cp(templateRoot, authorDirectory, { recursive: true }),
  ]);

  run("corepack", [
    "pnpm",
    "--filter",
    "@memory-cortex/connector-sdk",
    "build",
  ]);
  run("npm", ["pack", "--pack-destination", packDirectory], sdkRoot);

  const sdkArchive = await oneArchive(packDirectory, "connector-sdk");
  const sdkRequire = createRequire(join(sdkRoot, "package.json"));
  const zodRoot = await packageRoot(sdkRequire.resolve("zod/package.json"));
  const typescriptRoot = await packageRoot(
    sdkRequire.resolve("typescript/package.json"),
  );

  run(
    "npm",
    [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-save",
      sdkArchive,
      zodRoot,
      typescriptRoot,
    ],
    authorDirectory,
  );
  run("npm", ["test", "--offline"], authorDirectory);
  run("npm", ["pack", "--pack-destination", packDirectory], authorDirectory);

  const archives = (await readdir(packDirectory))
    .filter((name) => name.endsWith(".tgz"))
    .sort();
  if (archives.length !== 2) {
    throw new Error("Expected SDK and example connector archives");
  }
  const templateArchiveName = archives.find(
    (name) => !name.includes("connector-sdk"),
  );
  if (templateArchiveName === undefined) {
    throw new Error("Example connector archive was not produced");
  }
  const templateArchive = join(packDirectory, templateArchiveName);

  run(
    "npm",
    [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-save",
      sdkArchive,
      templateArchive,
      zodRoot,
    ],
    consumerDirectory,
  );

  const installedSdk = join(
    consumerDirectory,
    "node_modules",
    "@memory-cortex",
    "connector-sdk",
  );
  const installedTemplate = join(
    consumerDirectory,
    "node_modules",
    "memory-cortex-connector-example-notes",
  );
  await verifySdkPackage(installedSdk);
  await verifyPublicTypeSnapshot(installedSdk);
  await verifyTemplatePackage(installedTemplate);
  await verifyPublicRuntime(installedSdk, installedTemplate);
  await verifyAuthorBoundaries();
  await scanPackage(installedSdk);
  await scanPackage(installedTemplate);

  process.stdout.write(
    `${JSON.stringify({
      package: basename(sdkArchive),
      version: "1.0.0",
      publicEntries: [".", "./oauth2", "./testing"],
      standaloneInstall: "passed",
      templateBuild: "passed",
      templateTests: "passed",
      templatePack: "passed",
      standardNpmPack: "passed",
      internalImports: "none",
      apiSnapshot: "matched",
      typeApiSnapshot: "matched",
      traceScan: "clean",
    })}\n`,
  );
} finally {
  await rm(temporary, { force: true, recursive: true });
}

async function verifyPublicTypeSnapshot(root) {
  const actual = {};
  const dist = join(root, "dist");
  for (const file of await filesBelow(dist)) {
    if (!file.endsWith(".d.ts")) continue;
    actual[relative(dist, file)] = createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
  }
  if (JSON.stringify(actual) !== JSON.stringify(publicTypeSnapshot)) {
    throw new Error(
      `Public SDK declaration snapshot changed: expected ${JSON.stringify(publicTypeSnapshot)}, received ${JSON.stringify(actual)}`,
    );
  }
}

async function verifyTemplatePackage(root) {
  const packageJson = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  );
  if (
    packageJson.name !== "memory-cortex-connector-example-notes" ||
    packageJson.license !== "Apache-2.0"
  ) {
    throw new Error("Packed connector template metadata is invalid");
  }
  await readFile(join(root, "LICENSE"), "utf8");
  await readFile(join(root, "README.md"), "utf8");
}

async function verifySdkPackage(root) {
  const packageJson = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  );
  if (
    packageJson.name !== "@memory-cortex/connector-sdk" ||
    packageJson.version !== "1.0.0" ||
    packageJson.private !== undefined ||
    packageJson.license !== "Apache-2.0" ||
    packageJson.engines?.node !== ">=22.13.0 <23" ||
    packageJson.dependencies?.zod !== "^3.24.2" ||
    Object.keys(packageJson.dependencies ?? {}).length !== 1 ||
    JSON.stringify(Object.keys(packageJson.exports ?? {}).sort()) !==
      JSON.stringify([".", "./oauth2", "./testing"])
  ) {
    throw new Error("Packed connector SDK metadata is invalid");
  }
  for (const lifecycle of [
    "preinstall",
    "install",
    "postinstall",
    "prepack",
    "prepare",
  ]) {
    if (packageJson.scripts?.[lifecycle] !== undefined) {
      throw new Error(
        `Packed connector SDK has lifecycle script: ${lifecycle}`,
      );
    }
  }
  for (const document of [
    "LICENSE",
    "README.md",
    "AUTHORING.md",
    "COMPATIBILITY.md",
    "SECURITY.md",
  ]) {
    await readFile(join(root, document), "utf8");
  }

  const staleRuntimeFiles = [
    "bounded-connector.js",
    "control.js",
    "errors.js",
    "host.js",
    "manifest.js",
    "types.js",
  ];
  for (const file of staleRuntimeFiles) {
    try {
      await stat(join(root, "dist", file));
      throw new Error(`Packed SDK contains private host artifact: ${file}`);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  for (const file of await filesBelow(join(root, "dist"))) {
    if (!/\.(?:d\.ts|js|map)$/u.test(file)) continue;
    const text = await readFile(file, "utf8");
    if (
      /@memory-cortex\/(?!connector-sdk(?:\/|["']))/u.test(text) ||
      /workspace:\*/u.test(text)
    ) {
      throw new Error(
        `Packed connector SDK exposes an internal import: ${relative(root, file)}`,
      );
    }
  }
}

async function verifyPublicRuntime(sdkRootPath, templateRootPath) {
  const sdk = await import(pathToFileURL(join(sdkRootPath, "dist/index.js")));
  const testing = await import(
    pathToFileURL(join(sdkRootPath, "dist/testing.js"))
  );
  const oauth2 = await import(
    pathToFileURL(join(sdkRootPath, "dist/oauth2.js"))
  );
  const example = await import(
    pathToFileURL(join(templateRootPath, "dist/index.js"))
  );
  for (const [entry, module] of [
    [".", sdk],
    ["./oauth2", oauth2],
    ["./testing", testing],
  ]) {
    const expected = publicExportSnapshot[entry];
    const actual = Object.keys(module).sort();
    if (
      !Array.isArray(expected) ||
      JSON.stringify(actual) !== JSON.stringify([...expected].sort())
    ) {
      throw new Error(
        `Public SDK exports changed for ${entry}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
      );
    }
  }
  for (const [module, names] of [
    [
      sdk,
      [
        "CONNECTOR_SDK_VERSION",
        "SourceConnectorError",
        "createConnectorInstance",
        "defineConnector",
        "validateConnectorManifest",
      ],
    ],
    [testing, ["MockConnectorHost", "runConnectorConformance"]],
    [oauth2, ["OAuthCredentialManager", "OAuthPkceService"]],
  ]) {
    for (const name of names) {
      if (!(name in module))
        throw new Error(`Public SDK export is missing: ${name}`);
    }
  }
  if (example.connector?.manifest?.connectorType !== "example.notes") {
    throw new Error(
      "Packed example connector did not load through public exports",
    );
  }
  if (
    !Object.isFrozen(example.manifest) ||
    !Object.isFrozen(example.connector.manifest)
  ) {
    throw new Error("Packed example connector exposes a mutable manifest");
  }

  const context = {
    clock: {
      now: () => new Date("2030-01-02T03:04:05.000Z"),
      sleep: async () => undefined,
    },
    credentials: {
      withSecret: async (_name, operation) =>
        operation(new Uint8Array([1, 2, 3])),
    },
    hasher: {
      create: () => ({ update: () => undefined, digest: async () => "digest" }),
      digestJson: async () => "digest",
    },
  };
  const connector = sdk.createConnectorInstance(example.connector, {
    instanceId: "clean-consumer",
    settings: {
      pageSize: 1,
      changes: [
        {
          kind: "upsert",
          id: "synthetic-note",
          revision: "revision-1",
          observedAt: "2030-01-02T03:04:05.000Z",
          body: "Synthetic package smoke",
        },
      ],
    },
    context,
  });
  const host = new testing.MockConnectorHost(connector);
  if (!Object.isFrozen(connector.manifest)) {
    throw new Error("Packed connector instance exposes a mutable manifest");
  }
  const result = await host.run();
  if (result.pagesApplied !== 1 || host.documents().length !== 1) {
    throw new Error("Packed SDK and connector failed clean consumer execution");
  }
}

async function verifyAuthorBoundaries() {
  const roots = [
    templateRoot,
    ...(await readdir(join(workspace, "packages"), { withFileTypes: true }))
      .filter(
        (entry) => entry.isDirectory() && entry.name.startsWith("connectors-"),
      )
      .map((entry) => join(workspace, "packages", entry.name)),
  ];
  const forbidden =
    /["']@memory-cortex\/(?:contracts|core|connector-host|conformance|mcp|installer|runtime-common|adapters-[^"']+|[^"']+-runtime|connectors-[^"']+)(?:\/[^"']*)?["']/u;
  for (const root of roots) {
    for (const file of await filesBelow(root)) {
      if (!/\.(?:ts|mts|cts|js|mjs|cjs)$/u.test(file)) continue;
      if (forbidden.test(await readFile(file, "utf8"))) {
        throw new Error(
          `Connector author boundary violation: ${relative(workspace, file)}`,
        );
      }
    }
  }
}

async function scanPackage(root) {
  const forbidden = [
    /\/(?:Users|home)\/[A-Za-z0-9_.-]+/u,
    /[A-Za-z]:\\Users\\/u,
    /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/iu,
  ];
  for (const file of await filesBelow(root)) {
    if ((await stat(file)).size > 10 * 1_024 * 1_024) continue;
    const text = await readFile(file, "utf8");
    if (forbidden.some((pattern) => pattern.test(text))) {
      throw new Error(`Packed connector trace scan failed: ${basename(file)}`);
    }
  }
}

async function oneArchive(directory, marker) {
  const names = (await readdir(directory)).filter(
    (name) => name.endsWith(".tgz") && name.includes(marker),
  );
  if (names.length !== 1) throw new Error(`Expected one ${marker} archive`);
  return join(directory, names[0]);
}

async function packageRoot(packageJsonPath) {
  return realpath(dirname(packageJsonPath));
}

async function filesBelow(root) {
  const files = [];
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop();
    if (directory === undefined) continue;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) files.push(path);
    }
  }
  return files.sort();
}

function run(command, args, cwd = workspace) {
  const result = spawnSync(command, args, {
    cwd,
    env: process.env,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} failed with status ${String(result.status)}: ${result.stderr || result.stdout}`,
    );
  }
}
