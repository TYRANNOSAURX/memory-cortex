import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { arch, platform } from "node:process";

const workspace = resolve(import.meta.dirname, "../..");
const temporary = await mkdtemp(join(tmpdir(), "memory-cortex-package-"));
const packDirectory = join(temporary, "pack");
const installDirectory = join(temporary, "install");
const homeDirectory = join(temporary, "home");

try {
  await Promise.all([
    mkdir(packDirectory, { recursive: true }),
    mkdir(homeDirectory, { recursive: true }),
  ]);
  run("corepack", [
    "pnpm",
    "--filter",
    "memory-cortex",
    "pack",
    "--pack-destination",
    packDirectory,
  ]);
  const archives = (await readdir(packDirectory)).filter((name) =>
    name.endsWith(".tgz"),
  );
  if (archives.length !== 1) throw new Error("Expected one CLI package");
  const archive = join(packDirectory, archives[0]);
  run("npm", [
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--prefix",
    installDirectory,
    archive,
  ]);

  const installed = join(installDirectory, "node_modules", "memory-cortex");
  run(process.execPath, [resolve(workspace, "packages/cli/scripts/build.mjs")]);
  for (const artifact of [
    "bin.js",
    "THIRD_PARTY_NOTICES.txt",
    "sbom.cdx.json",
  ]) {
    const [packed, rebuilt] = await Promise.all([
      readFile(join(installed, "dist", artifact)),
      readFile(resolve(workspace, "packages/cli/dist", artifact)),
    ]);
    if (!packed.equals(rebuilt))
      throw new Error(`CLI package build is not reproducible: ${artifact}`);
  }
  const packageJson = JSON.parse(
    await readFile(join(installed, "package.json"), "utf8"),
  );
  if (Object.keys(packageJson.dependencies ?? {}).length !== 0)
    throw new Error(
      "CLI package has unexpected external JavaScript dependencies",
    );
  const optionalNativePackages = [
    "sqlite-vec-darwin-arm64",
    "sqlite-vec-darwin-x64",
    "sqlite-vec-linux-arm64",
    "sqlite-vec-linux-x64",
    "sqlite-vec-windows-x64",
  ];
  if (
    !optionalNativePackages.every(
      (name) => packageJson.optionalDependencies?.[name] === "0.1.9",
    )
  ) {
    throw new Error("CLI optional native runtime inventory is incomplete");
  }
  const license = await readFile(join(installed, "LICENSE"), "utf8");
  if (!/^\s*Apache License\s*\n\s*Version 2\.0/u.test(license))
    throw new Error("CLI package is missing its Apache-2.0 license text");
  const notices = await readFile(
    join(installed, "dist", "THIRD_PARTY_NOTICES.txt"),
    "utf8",
  );
  for (const packageName of [
    "imapflow",
    "nodemailer",
    "sqlite-vec",
    ...optionalNativePackages,
    "zod",
  ]) {
    if (!notices.includes(`${packageName}@`))
      throw new Error(
        `CLI package notice inventory is incomplete: ${packageName}`,
      );
  }
  const sbom = JSON.parse(
    await readFile(join(installed, "dist", "sbom.cdx.json"), "utf8"),
  );
  const packedBinary = await readFile(join(installed, "dist", "bin.js"));
  const binaryHash = createHash("sha256").update(packedBinary).digest("hex");
  if (
    sbom.bomFormat !== "CycloneDX" ||
    sbom.specVersion !== "1.5" ||
    sbom.metadata?.component?.name !== "memory-cortex" ||
    sbom.metadata?.component?.hashes?.[0]?.alg !== "SHA-256" ||
    sbom.metadata.component.hashes[0].content !== binaryHash ||
    !Array.isArray(sbom.components) ||
    ![
      "imapflow",
      "nodemailer",
      "sqlite-vec",
      ...optionalNativePackages,
      "zod",
    ].every((name) =>
      sbom.components.some((component) => component?.name === name),
    )
  )
    throw new Error("CLI package SBOM is missing or inconsistent");
  const componentRefs = new Map(
    sbom.components.map((component) => [component.name, component["bom-ref"]]),
  );
  const dependencyGraph = new Map(
    (sbom.dependencies ?? []).map((dependency) => [
      dependency.ref,
      dependency.dependsOn,
    ]),
  );
  const dependencyNames = (name) => {
    const reference = componentRefs.get(name);
    const references = reference && dependencyGraph.get(reference);
    if (!Array.isArray(references))
      throw new Error(`CLI package SBOM dependency node is missing: ${name}`);
    return new Set(
      references.map((item) => {
        for (const [candidate, candidateRef] of componentRefs) {
          if (candidateRef === item) return candidate;
        }
        throw new Error(
          `CLI package SBOM dependency reference is unknown: ${item}`,
        );
      }),
    );
  };
  const imapflowDependencies = dependencyNames("imapflow");
  for (const dependency of [
    "@zone-eu/mailsplit",
    "encoding-japanese",
    "iconv-lite",
    "libbase64",
    "libmime",
    "libqp",
    "nodemailer",
    "socks",
  ]) {
    if (!imapflowDependencies.has(dependency))
      throw new Error(
        `CLI package SBOM is missing the imapflow dependency edge: ${dependency}`,
      );
  }
  const sqliteVecDependencies = dependencyNames("sqlite-vec");
  if (!optionalNativePackages.every((name) => sqliteVecDependencies.has(name)))
    throw new Error("CLI package SBOM is missing sqlite-vec optional edges");
  const nativePackage = new Map([
    ["darwin-arm64", ["sqlite-vec-darwin-arm64", "vec0.dylib"]],
    ["darwin-x64", ["sqlite-vec-darwin-x64", "vec0.dylib"]],
    ["linux-arm64", ["sqlite-vec-linux-arm64", "vec0.so"]],
    ["linux-x64", ["sqlite-vec-linux-x64", "vec0.so"]],
    ["win32-x64", ["sqlite-vec-windows-x64", "vec0.dll"]],
  ]).get(`${platform}-${arch}`);
  if (nativePackage === undefined)
    throw new Error("Package smoke is running on an unsupported platform");
  const [nativePackageName, nativeExport] = nativePackage;
  const installedRequire = createRequire(join(installed, "package.json"));
  const nativePath = installedRequire.resolve(
    `${nativePackageName}/${nativeExport}`,
  );
  const nativeHash = createHash("sha256")
    .update(await readFile(nativePath))
    .digest("hex");
  const nativeComponent = sbom.components.find(
    (component) => component?.name === nativePackageName,
  );
  if (
    nativeComponent?.scope !== "optional" ||
    nativeComponent.hashes?.[0]?.alg !== "SHA-256" ||
    nativeComponent.hashes[0].content !== nativeHash ||
    !nativeComponent.properties?.some(
      (property) =>
        property?.name === "memory-cortex:optional-runtime" &&
        property.value === "true",
    )
  ) {
    throw new Error("CLI native runtime SBOM hash is missing or inconsistent");
  }
  const packedEdge = await readFile(
    join(installed, "dist", "assets", "edge.bundle.mjs"),
    "utf8",
  );
  for (const marker of [
    "memory-cortex-edge-failure",
    "access-assertion",
    "access-verification",
    "internal-request",
    "core-binding",
    "authentication_failed",
    "runtime_unavailable",
    "access-jwks-unavailable",
    "access-signature-invalid",
    "access-claims-invalid",
    "access-credential-ambiguous",
  ]) {
    if (!packedEdge.includes(marker))
      throw new Error(`Packed edge runtime is stale: ${marker}`);
  }
  await scanPackage(installed);

  const binary = join(installed, "dist", "bin.js");
  const invocationEnvironment = {
    ...process.env,
    HOME: homeDirectory,
    XDG_CONFIG_HOME: join(homeDirectory, ".config"),
    USERPROFILE: homeDirectory,
  };
  const invoked = invokeBinary(binary, ["plan"], invocationEnvironment);
  if (
    invoked.status !== 1 ||
    !/^\{"ok":false,"code":"command-invalid"\}\n$/u.test(invoked.stdout) ||
    invoked.stderr !== ""
  ) {
    throw new Error("Packed CLI did not execute cleanly under Node 22");
  }

  const initialized = invokeBinary(
    binary,
    [
      "init",
      "local",
      "--profile",
      "exact-only",
      "--space",
      "Package Smoke",
      "--client",
      "generic-mcp",
      "--yes",
    ],
    invocationEnvironment,
  );
  assertCliSuccess(initialized, "init", "installed");
  const verified = invokeBinary(
    binary,
    ["verify", "local", "--install-id", "local"],
    invocationEnvironment,
  );
  assertCliSuccess(verified, "verify", "healthy");
  const uninstalled = invokeBinary(
    binary,
    ["uninstall", "local", "--install-id", "local", "--yes"],
    invocationEnvironment,
  );
  assertCliSuccess(uninstalled, "uninstall", "uninstalled");
  process.stdout.write(
    `${JSON.stringify({ package: basename(archive), node: process.version, bundledJavaScript: true, nativeRuntime: "platform-optional-dependency", reproducible: true, traceScan: "clean", localExactLifecycle: "passed" })}\n`,
  );
} finally {
  run(process.execPath, [
    resolve(workspace, "packages/cli/scripts/package-license.mjs"),
    "cleanup",
  ]);
  await rm(temporary, { recursive: true, force: true });
}

function invokeBinary(binary, args, environment) {
  return spawnSync(process.execPath, [binary, ...args], {
    cwd: installDirectory,
    env: environment,
    encoding: "utf8",
  });
}

function assertCliSuccess(result, command, status) {
  let output;
  try {
    output = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`Packed CLI ${command} returned invalid JSON`, {
      cause: error,
    });
  }
  if (
    result.status !== 0 ||
    result.stderr !== "" ||
    output?.ok !== true ||
    output?.command !== command ||
    output?.status !== status
  ) {
    throw new Error(
      `Packed CLI ${command} lifecycle check failed: ${JSON.stringify({
        status: result.status,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
      })}`,
    );
  }
}

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: workspace,
    env: process.env,
    encoding: "utf8",
  });
  if (result.status !== 0)
    throw new Error(`${command} failed with status ${String(result.status)}`);
}

async function scanPackage(root) {
  const forbidden = [
    /\/(?:Users|home)\/[A-Za-z0-9_.-]+/u,
    /[A-Za-z]:\\Users\\/u,
  ];
  const mailbox = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/iu;
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop();
    if (directory === undefined) continue;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
        continue;
      }
      if (!entry.isFile() || (await stat(path)).size > 10 * 1_024 * 1_024)
        continue;
      const text = await readFile(path, "utf8");
      const isThirdPartyNotice =
        path === join(root, "dist", "THIRD_PARTY_NOTICES.txt");
      if (
        forbidden.some((pattern) => pattern.test(text)) ||
        (!isThirdPartyNotice && mailbox.test(text))
      )
        throw new Error(`Packed artifact trace scan failed: ${entry.name}`);
    }
  }
}
