import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = resolve(packageRoot, "deployment");
await mkdir(outputDirectory, { recursive: true });

for (const [name, entry] of [
  ["core", "src/core-entry.ts"],
  ["edge", "src/edge-entry.ts"],
]) {
  await build({
    absWorkingDir: packageRoot,
    entryPoints: [entry],
    outfile: resolve(outputDirectory, `${name}.bundle.mjs`),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2023",
    conditions: ["worker", "browser", "import"],
    external: ["cloudflare:workers"],
    legalComments: "eof",
    sourcemap: false,
    charset: "utf8",
    logLevel: "warning",
  });
}
