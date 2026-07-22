import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const persistence = await mkdtemp(resolve(tmpdir(), "memory-cortex-d1-"));
const executable = resolve(
  packageRoot,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "wrangler.cmd" : "wrangler",
);
try {
  const result = spawnSync(
    executable,
    [
      "d1",
      "migrations",
      "apply",
      "memory-cortex-cloud-runtime-test",
      "--local",
      "--config",
      "wrangler.workerd-test.jsonc",
      "--persist-to",
      persistence,
    ],
    {
      cwd: packageRoot,
      encoding: "utf8",
      env: { ...process.env, CI: "true" },
    },
  );
  if (result.status !== 0 || !result.stdout.includes("0001_cloud_runtime.sql"))
    throw new Error(
      `D1 migration check failed\n${result.stdout}\n${result.stderr}`,
    );
} finally {
  await rm(persistence, { recursive: true, force: true });
}
