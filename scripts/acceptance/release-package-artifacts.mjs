import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const workspace = resolve(import.meta.dirname, "../..");
const releaseVersion = process.env["MEMORY_CORTEX_RELEASE_VERSION"] ?? "1.0.0";
const canonicalRepository = process.env["MEMORY_CORTEX_RELEASE_REPOSITORY"]
  ?.trim()
  .replace(/\/+$/u, "");
if (
  canonicalRepository !== undefined &&
  !/^https:\/\/github\.com\/[^/]+\/[^/]+$/u.test(canonicalRepository)
) {
  throw new Error(
    "MEMORY_CORTEX_RELEASE_REPOSITORY must be a canonical HTTPS GitHub repository URL",
  );
}
const temporary = await mkdtemp(join(tmpdir(), "memory-cortex-release-pack-"));

try {
  run("corepack", [
    "pnpm",
    "--filter",
    "@memory-cortex/connector-sdk",
    "build",
  ]);

  const first = await packSet("first");
  const second = await packSet("second");

  assertSameArtifact(first.cli, second.cli);
  assertSameArtifact(first.sdk, second.sdk);
  verifyPackage(first.cli, cliPolicy());
  verifyPackage(first.sdk, sdkPolicy());

  process.stdout.write(
    `${JSON.stringify({
      result: "passed",
      releaseVersion,
      artifacts: [summary(first.cli), summary(first.sdk)],
      registryOwnership: "external-unproven",
      provenanceAttestation: "external-unproven",
      canonicalRepository: canonicalRepository ?? "external-unproven",
      publication: "not-performed",
    })}\n`,
  );
} finally {
  await rm(temporary, { force: true, recursive: true });
}

async function packSet(label) {
  return {
    cli: await pack(resolve(workspace, "packages/cli"), join(temporary, label)),
    sdk: await pack(
      resolve(workspace, "packages/connector-sdk"),
      join(temporary, label),
    ),
  };
}

async function pack(packageRoot, destination) {
  await mkdir(destination, { recursive: true });
  let output;
  try {
    output = run(
      "npm",
      ["--silent", "pack", "--json", "--pack-destination", destination],
      packageRoot,
    );
  } finally {
    if (packageRoot === resolve(workspace, "packages/cli")) {
      run(
        process.execPath,
        [resolve(packageRoot, "scripts/package-license.mjs"), "cleanup"],
        packageRoot,
      );
    }
  }
  let reports;
  try {
    reports = JSON.parse(output);
  } catch (error) {
    throw new Error(`npm pack did not return JSON for ${packageRoot}`, {
      cause: error,
    });
  }
  if (!Array.isArray(reports) || reports.length !== 1) {
    throw new Error(
      `npm pack returned an unexpected report for ${packageRoot}`,
    );
  }
  const report = reports[0];
  if (
    report === null ||
    typeof report !== "object" ||
    typeof report.filename !== "string" ||
    !Array.isArray(report.files)
  ) {
    throw new Error(`npm pack returned an invalid report for ${packageRoot}`);
  }
  const archive = join(destination, report.filename);
  const bytes = await readFile(archive);
  const metadata = JSON.parse(
    await readFile(join(packageRoot, "package.json"), "utf8"),
  );
  return {
    report,
    metadata,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function cliPolicy() {
  return {
    name: "memory-cortex",
    version: releaseVersion,
    exactFiles: new Set([
      "LICENSE",
      "README.md",
      "dist/THIRD_PARTY_NOTICES.txt",
      "dist/assets/0001_cloud_runtime.sql",
      "dist/assets/core.bundle.mjs",
      "dist/assets/edge.bundle.mjs",
      "dist/bin.js",
      "dist/sbom.cdx.json",
      "package.json",
    ]),
    exports: undefined,
    repositoryDirectory: "packages/cli",
  };
}

function sdkPolicy() {
  return {
    name: "@memory-cortex/connector-sdk",
    version: releaseVersion,
    exactFiles: undefined,
    exports: [".", "./oauth2", "./testing"],
    repositoryDirectory: "packages/connector-sdk",
  };
}

function verifyPackage(artifact, policy) {
  const { metadata, report } = artifact;
  if (metadata.name !== policy.name || metadata.version !== policy.version) {
    throw new Error(
      `Release metadata mismatch: expected ${policy.name}@${policy.version}, received ${String(metadata.name)}@${String(metadata.version)}`,
    );
  }
  if (
    metadata.private !== undefined ||
    metadata.license !== "Apache-2.0" ||
    metadata.engines?.node !== ">=22.13.0 <23" ||
    metadata.publishConfig?.access !== "public" ||
    metadata.publishConfig?.provenance !== true
  ) {
    throw new Error(`${policy.name} is missing public release metadata`);
  }
  if (canonicalRepository === undefined) {
    if (
      metadata.repository !== undefined ||
      metadata.homepage !== undefined ||
      metadata.bugs !== undefined
    ) {
      throw new Error(
        `${policy.name} contains unresolved source-preview repository metadata`,
      );
    }
  } else if (
    metadata.repository?.type !== "git" ||
    metadata.repository?.url !== `git+${canonicalRepository}.git` ||
    metadata.repository?.directory !== policy.repositoryDirectory ||
    metadata.homepage !== `${canonicalRepository}#readme` ||
    metadata.bugs?.url !== `${canonicalRepository}/issues`
  ) {
    throw new Error(
      `${policy.name} repository metadata does not match MEMORY_CORTEX_RELEASE_REPOSITORY`,
    );
  }
  for (const lifecycle of ["preinstall", "install", "postinstall"]) {
    if (metadata.scripts?.[lifecycle] !== undefined) {
      throw new Error(`${policy.name} has a forbidden ${lifecycle} script`);
    }
  }
  const runtimeDependencies = Object.values(metadata.dependencies ?? {});
  if (
    runtimeDependencies.some((value) => String(value).startsWith("workspace:"))
  ) {
    throw new Error(`${policy.name} exposes a workspace runtime dependency`);
  }
  if (policy.exports !== undefined) {
    const actualExports = Object.keys(metadata.exports ?? {}).sort();
    if (
      JSON.stringify(actualExports) !==
      JSON.stringify([...policy.exports].sort())
    ) {
      throw new Error(`${policy.name} export map changed`);
    }
  }

  const paths = report.files.map((file) => file.path);
  if (
    paths.some(
      (path) =>
        typeof path !== "string" ||
        path.startsWith("/") ||
        path.split("/").includes("..") ||
        path.includes("node_modules") ||
        path.endsWith(".tsbuildinfo"),
    )
  ) {
    throw new Error(`${policy.name} contains an unsafe or undeclared path`);
  }
  if (policy.exactFiles !== undefined) {
    if (
      paths.length !== policy.exactFiles.size ||
      paths.some((path) => !policy.exactFiles.has(path))
    ) {
      throw new Error(
        `${policy.name} package files differ from the release allowlist: ${JSON.stringify(paths)}`,
      );
    }
  } else {
    const required = new Set([
      "AUTHORING.md",
      "COMPATIBILITY.md",
      "LICENSE",
      "README.md",
      "SECURITY.md",
      "package.json",
    ]);
    for (const path of paths) {
      if (required.delete(path)) continue;
      if (!/^dist\/.+\.(?:d\.ts|d\.ts\.map|js|js\.map)$/u.test(path)) {
        throw new Error(`${policy.name} contains an unexpected file: ${path}`);
      }
    }
    if (required.size > 0) {
      throw new Error(
        `${policy.name} is missing package documents: ${[...required].join(", ")}`,
      );
    }
  }
  if (!paths.includes("LICENSE") || !paths.includes("README.md")) {
    throw new Error(`${policy.name} package omits required legal/readme files`);
  }
}

function assertSameArtifact(first, second) {
  if (
    first.report.filename !== second.report.filename ||
    first.sha256 !== second.sha256 ||
    first.report.integrity !== second.report.integrity ||
    first.report.shasum !== second.report.shasum
  ) {
    throw new Error(`${first.metadata.name} npm tarball is not reproducible`);
  }
}

function summary(artifact) {
  return {
    name: artifact.metadata.name,
    version: artifact.metadata.version,
    filename: artifact.report.filename,
    sha256: artifact.sha256,
    integrity: artifact.report.integrity,
    files: artifact.report.entryCount,
    bytes: artifact.report.size,
    reproducible: true,
  };
}

function run(command, args, cwd = workspace) {
  const result = spawnSync(command, args, {
    cwd,
    env: process.env,
    encoding: "utf8",
    maxBuffer: 20 * 1_024 * 1_024,
  });
  if (result.status !== 0) {
    const detail = [result.stderr.trim(), result.stdout.trim()]
      .filter((value) => value.length > 0)
      .join("\n");
    throw new Error(
      `${command} failed with status ${String(result.status)}${detail.length > 0 ? `:\n${detail}` : ""}`,
    );
  }
  return result.stdout;
}
