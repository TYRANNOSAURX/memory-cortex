import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";

const [output, nodeExecutable, cliExecutable, sqliteExtension] =
  process.argv.slice(2);

if (
  [output, nodeExecutable, cliExecutable, sqliteExtension].some(
    (value) => value === undefined || value.length === 0,
  )
) {
  throw new Error(
    "usage: generate-bundle-sbom.mjs OUTPUT NODE CLI SQLITE_EXTENSION",
  );
}

async function sha256(path) {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

function component({ type, name, version, bomRef, hash, license }) {
  const licenseChoice = license.includes(" OR ")
    ? { expression: license }
    : { license: { id: license } };
  return {
    type,
    name,
    version,
    "bom-ref": bomRef,
    hashes: [{ alg: "SHA-256", content: hash }],
    licenses: [licenseChoice],
  };
}

const appRef = "pkg:generic/memory-cortex-macos@1.0.0?arch=arm64";
const nodeRef = "pkg:generic/node@22.23.1?arch=arm64&os=darwin";
const cliRef = "pkg:npm/memory-cortex@1.0.0";
const sqliteRef = "pkg:npm/sqlite-vec-darwin-arm64@0.1.9";
const document = {
  bomFormat: "CycloneDX",
  specVersion: "1.5",
  version: 1,
  metadata: {
    component: {
      type: "application",
      name: "Memory Cortex for macOS",
      version: "1.0.0",
      "bom-ref": appRef,
      licenses: [{ license: { id: "Apache-2.0" } }],
      properties: [
        { name: "memory-cortex:target-os", value: "macOS 14+" },
        { name: "memory-cortex:target-architecture", value: "arm64" },
        { name: "memory-cortex:distribution", value: "local-ad-hoc" },
        {
          name: "memory-cortex:executable-integrity",
          value: "sealed-by-outer-code-signature",
        },
      ],
    },
  },
  components: [
    component({
      type: "framework",
      name: "Node.js",
      version: "22.23.1",
      bomRef: nodeRef,
      hash: await sha256(nodeExecutable),
      license: "MIT",
    }),
    component({
      type: "application",
      name: "memory-cortex",
      version: "1.0.0",
      bomRef: cliRef,
      hash: await sha256(cliExecutable),
      license: "Apache-2.0",
    }),
    component({
      type: "library",
      name: "sqlite-vec-darwin-arm64",
      version: "0.1.9",
      bomRef: sqliteRef,
      hash: await sha256(sqliteExtension),
      license: "MIT OR Apache-2.0",
    }),
  ],
  dependencies: [
    { ref: appRef, dependsOn: [nodeRef, cliRef] },
    { ref: cliRef, dependsOn: [sqliteRef] },
    { ref: nodeRef, dependsOn: [] },
    { ref: sqliteRef, dependsOn: [] },
  ],
  properties: [
    { name: "memory-cortex:generator", value: basename(import.meta.filename) },
    {
      name: "memory-cortex:nested-cli-sbom",
      value: "SBOM/cli.sbom.cdx.json",
    },
  ],
};

await writeFile(output, `${JSON.stringify(document, null, 2)}\n`, {
  encoding: "utf8",
  mode: 0o644,
});
