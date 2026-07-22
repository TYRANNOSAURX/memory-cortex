import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { arch, platform } from "node:process";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { getLoadablePath } from "sqlite-vec";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(packageRoot, "../..");
const outputDirectory = resolve(packageRoot, "dist");
const assetDirectory = resolve(outputDirectory, "assets");
const sqliteVecPlatformPackage = new Map([
  ["darwin-arm64", "sqlite-vec-darwin-arm64"],
  ["darwin-x64", "sqlite-vec-darwin-x64"],
  ["linux-arm64", "sqlite-vec-linux-arm64"],
  ["linux-x64", "sqlite-vec-linux-x64"],
  ["win32-x64", "sqlite-vec-windows-x64"],
]).get(`${platform}-${arch}`);
const sqliteExperimentalWarningGuard = `
const __memoryCortexEmitWarning = process.emitWarning;
process.emitWarning = function (warning, ...args) {
  const message = warning instanceof Error ? warning.message : String(warning);
  if (
    message === "SQLite is an experimental feature and might change at any time"
  ) return;
  return Reflect.apply(__memoryCortexEmitWarning, this, [warning, ...args]);
};
queueMicrotask(() => {
  process.emitWarning = __memoryCortexEmitWarning;
});
`.trim();

await rm(outputDirectory, { recursive: true, force: true });
await mkdir(assetDirectory, { recursive: true });

const bundle = await build({
  absWorkingDir: packageRoot,
  entryPoints: ["src/bin.ts"],
  outfile: resolve(outputDirectory, "bin.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22.13",
  conditions: ["node", "import"],
  alias: { pino: "./src/pino-stub.cjs" },
  plugins: [
    {
      // Node 22 emits an ExperimentalWarning as soon as node:sqlite is loaded.
      // Defer that one built-in until after the narrow banner guard is active;
      // every other process warning still passes through unchanged.
      name: "defer-node-sqlite",
      setup(context) {
        context.onResolve({ filter: /^node:sqlite$/ }, (args) =>
          args.kind === "import-statement"
            ? { path: args.path, namespace: "deferred-node-sqlite" }
            : { path: args.path, external: true },
        );
        context.onLoad(
          { filter: /.*/, namespace: "deferred-node-sqlite" },
          () => ({
            contents:
              'const sqlite = require("node:sqlite"); export const DatabaseSync = sqlite.DatabaseSync;',
            loader: "js",
          }),
        );
      },
    },
    {
      name: "sanitize-bundled-package-metadata",
      setup(context) {
        context.onLoad({ filter: /package\.json$/ }, async ({ path }) => {
          if (!path.includes("node_modules")) return null;
          const metadata = JSON.parse(await readFile(path, "utf8"));
          for (const key of ["author", "contributors", "maintainers"])
            delete metadata[key];
          return { contents: JSON.stringify(metadata), loader: "json" };
        });
      },
    },
  ],
  banner: {
    js: `import { createRequire as __memoryCortexCreateRequire } from "node:module"; const require = __memoryCortexCreateRequire(import.meta.url);\n${sqliteExperimentalWarningGuard}`,
  },
  legalComments: "eof",
  metafile: true,
  sourcemap: false,
  charset: "utf8",
  logLevel: "warning",
});

const optionalRuntimeComponents = await readOptionalRuntimeComponents();
const thirdPartyComponents = await writeThirdPartyNotices(
  bundle.metafile,
  resolve(outputDirectory, "THIRD_PARTY_NOTICES.txt"),
  optionalRuntimeComponents,
);
await writeSbom(
  thirdPartyComponents,
  resolve(outputDirectory, "sbom.cdx.json"),
);

await Promise.all([
  copyFile(
    resolve(workspaceRoot, "packages/cloud-runtime/deployment/core.bundle.mjs"),
    resolve(assetDirectory, "core.bundle.mjs"),
  ),
  copyFile(
    resolve(workspaceRoot, "packages/cloud-runtime/deployment/edge.bundle.mjs"),
    resolve(assetDirectory, "edge.bundle.mjs"),
  ),
  copyFile(
    resolve(
      workspaceRoot,
      "packages/cloud-runtime/migrations/0001_cloud_runtime.sql",
    ),
    resolve(assetDirectory, "0001_cloud_runtime.sql"),
  ),
]);

await chmod(resolve(outputDirectory, "bin.js"), 0o755);

async function writeThirdPartyNotices(
  metafile,
  outputPath,
  optionalComponents,
) {
  const roots = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const absolute = resolve(packageRoot, input).replaceAll("\\", "/");
    const marker = "/node_modules/";
    const offset = absolute.lastIndexOf(marker);
    if (offset < 0) continue;
    const base = absolute.slice(0, offset + marker.length);
    const parts = absolute.slice(offset + marker.length).split("/");
    const relative =
      parts[0]?.startsWith("@") === true
        ? `${parts[0]}/${parts[1] ?? ""}`
        : (parts[0] ?? "");
    if (relative.length > 0 && !relative.startsWith(".pnpm"))
      roots.add(`${base}${relative}`);
  }

  const components = [];
  for (const root of [...roots].sort(compareText)) {
    const metadata = JSON.parse(await readFile(`${root}/package.json`, "utf8"));
    if (
      typeof metadata.name !== "string" ||
      metadata.name.length === 0 ||
      typeof metadata.version !== "string" ||
      metadata.version.length === 0 ||
      typeof metadata.license !== "string" ||
      metadata.license.length === 0
    )
      throw new Error("Bundled package metadata is incomplete");
    const licenseFiles = (await readdir(root))
      .filter((name) =>
        /^(?:licen[cs]e|copying|notice)(?:[._-].*)?$/iu.test(name),
      )
      .sort(compareText);
    const licenses =
      licenseFiles.length === 0 && isSqliteVecPackage(metadata.name)
        ? await sqliteVecLicenses()
        : await readLicenseFiles(root, metadata.name, licenseFiles);
    components.push({
      name: metadata.name,
      version: metadata.version,
      license: normalizeLicense(metadata.license),
      licenses,
      relationship: "bundled",
      hashes: [],
      dependencyNames: Object.keys({
        ...(metadata.dependencies ?? {}),
        ...(metadata.optionalDependencies ?? {}),
        ...(metadata.peerDependencies ?? {}),
      }).sort(compareText),
    });
  }

  components.push(...optionalComponents);

  const byIdentity = new Map();
  for (const component of components) {
    const identity = `${component.name}@${component.version}`;
    const existing = byIdentity.get(identity);
    if (
      existing !== undefined &&
      JSON.stringify(existing) !== JSON.stringify(component)
    )
      throw new Error(`Bundled package metadata conflicts: ${identity}`);
    byIdentity.set(identity, component);
  }
  const unique = [...byIdentity.values()].sort((left, right) =>
    compareText(
      `${left.name}@${left.version}`,
      `${right.name}@${right.version}`,
    ),
  );
  if (unique.length === 0)
    throw new Error("Bundled package notice inventory is empty");

  const sections = unique.map((component) => {
    const texts = component.licenses
      .map(({ name, text }) => `File: ${name}\n\n${text}`)
      .join("\n\n");
    return `${component.name}@${component.version}\nDistribution relationship: ${component.relationship}\nLicense expression: ${component.license}\n\n${texts}`;
  });
  const notice = [
    "Memory Cortex - Third-Party Notices",
    "",
    "This distribution contains bundled and platform-selected optional third-party components.",
    "",
    ...sections.flatMap((section, index) => [
      index === 0
        ? ""
        : "--------------------------------------------------------------------------------",
      section,
      "",
    ]),
  ].join("\n");
  await writeFile(outputPath, `${notice.trim()}\n`, { mode: 0o644 });
  return unique;
}

async function readOptionalRuntimeComponents() {
  const metadata = JSON.parse(
    await readFile(resolve(packageRoot, "package.json"), "utf8"),
  );
  const declarations = Object.entries(metadata.optionalDependencies ?? {});
  if (declarations.length === 0)
    throw new Error("Optional runtime component inventory is empty");
  if (sqliteVecPlatformPackage === undefined)
    throw new Error(
      `Unsupported sqlite-vec build platform: ${platform}-${arch}`,
    );
  const extensionPath = getLoadablePath();
  const extension = await readFile(extensionPath);
  const extensionSha256 = createHash("sha256").update(extension).digest("hex");
  const licenses = await sqliteVecLicenses();
  return declarations
    .map(([name, version]) => {
      if (
        !isSqliteVecPackage(name) ||
        name === "sqlite-vec" ||
        typeof version !== "string" ||
        version.length === 0
      ) {
        throw new Error(`Unsupported optional runtime component: ${name}`);
      }
      return {
        name,
        version,
        license: "MIT OR Apache-2.0",
        licenses,
        relationship: "optional-runtime",
        dependencyNames: [],
        hashes:
          name === sqliteVecPlatformPackage
            ? [{ alg: "SHA-256", content: extensionSha256 }]
            : [],
      };
    })
    .sort((left, right) => compareText(left.name, right.name));
}

async function readLicenseFiles(root, packageName, names) {
  if (names.length === 0)
    throw new Error(`Bundled package has no license text: ${packageName}`);
  const licenses = [];
  for (const name of names) {
    const text = await readFile(`${root}/${name}`, "utf8");
    if (Buffer.byteLength(text, "utf8") > 512 * 1_024)
      throw new Error(
        `Bundled package license is unexpectedly large: ${packageName}`,
      );
    const normalized = text.trim();
    if (normalized.length === 0)
      throw new Error(`Bundled package license is empty: ${packageName}`);
    licenses.push({ name, text: normalized });
  }
  return licenses;
}

async function sqliteVecLicenses() {
  const mit = (
    await readFile(
      resolve(packageRoot, "licenses/sqlite-vec-LICENSE-MIT.txt"),
      "utf8",
    )
  ).trim();
  const projectApache = await readFile(
    resolve(workspaceRoot, "LICENSE"),
    "utf8",
  );
  const apache = projectApache
    .replace(
      "Copyright 2026 Memory Cortex contributors",
      "Copyright 2024 Alex Garcia",
    )
    .trim();
  if (
    mit.length === 0 ||
    apache === projectApache.trim() ||
    !apache.includes("Copyright 2024 Alex Garcia")
  ) {
    throw new Error("Vendored sqlite-vec license texts are invalid");
  }
  return [
    { name: "LICENSE-MIT", text: mit },
    { name: "LICENSE-APACHE", text: apache },
  ];
}

function isSqliteVecPackage(name) {
  return name === "sqlite-vec" || name.startsWith("sqlite-vec-");
}

function normalizeLicense(license) {
  return license === "MIT OR Apache" ? "MIT OR Apache-2.0" : license;
}

async function writeSbom(components, outputPath) {
  const packageMetadata = JSON.parse(
    await readFile(resolve(packageRoot, "package.json"), "utf8"),
  );
  if (
    typeof packageMetadata.name !== "string" ||
    packageMetadata.name.length === 0 ||
    typeof packageMetadata.version !== "string" ||
    packageMetadata.version.length === 0 ||
    typeof packageMetadata.license !== "string" ||
    packageMetadata.license.length === 0
  )
    throw new Error("CLI package metadata is incomplete");
  const binary = await readFile(resolve(outputDirectory, "bin.js"));
  const rootRef = `pkg:npm/${packageMetadata.name}@${packageMetadata.version}`;
  const libraries = components.map((component) => ({
    type: "library",
    "bom-ref": packagePurl(component.name, component.version),
    name: component.name,
    version: component.version,
    scope: component.relationship === "bundled" ? "required" : "optional",
    licenses: [{ expression: component.license }],
    purl: packagePurl(component.name, component.version),
    ...(component.hashes.length === 0 ? {} : { hashes: component.hashes }),
    properties: [
      {
        name: "memory-cortex:bundled",
        value: String(component.relationship === "bundled"),
      },
      {
        name: "memory-cortex:optional-runtime",
        value: String(component.relationship === "optional-runtime"),
      },
      ...(component.hashes.length === 0
        ? []
        : [
            {
              name: "memory-cortex:observed-build-platform",
              value: `${platform}-${arch}`,
            },
          ]),
    ],
  }));
  const refsByName = new Map();
  for (const component of components) {
    if (refsByName.has(component.name))
      throw new Error(
        `SBOM cannot resolve multiple bundled versions of ${component.name}`,
      );
    refsByName.set(
      component.name,
      packagePurl(component.name, component.version),
    );
  }
  const libraryDependencies = components.map((component) => ({
    ref: packagePurl(component.name, component.version),
    dependsOn: [...new Set(component.dependencyNames)]
      .map((name) => refsByName.get(name))
      .filter((reference) => reference !== undefined)
      .sort(compareText),
  }));
  const sbom = {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      component: {
        type: "application",
        "bom-ref": rootRef,
        name: packageMetadata.name,
        version: packageMetadata.version,
        licenses: [{ expression: packageMetadata.license }],
        purl: rootRef,
        hashes: [
          {
            alg: "SHA-256",
            content: createHash("sha256").update(binary).digest("hex"),
          },
        ],
      },
    },
    components: libraries,
    dependencies: [
      { ref: rootRef, dependsOn: libraries.map((item) => item["bom-ref"]) },
      ...libraryDependencies,
    ],
  };
  await writeFile(outputPath, `${JSON.stringify(sbom, null, 2)}\n`, {
    mode: 0o644,
  });
}

function packagePurl(name, version) {
  const encodedName = name.startsWith("@")
    ? `%40${name.slice(1).split("/").map(encodeURIComponent).join("/")}`
    : encodeURIComponent(name);
  return `pkg:npm/${encodedName}@${encodeURIComponent(version)}`;
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}
