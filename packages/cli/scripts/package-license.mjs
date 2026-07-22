import { constants } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";

const action = process.argv[2];
const source = resolve(import.meta.dirname, "../../../LICENSE");
const target = resolve(import.meta.dirname, "../LICENSE");
const marker = resolve(import.meta.dirname, "../.generated-license");

if (action === "prepare") await prepare();
else if (action === "cleanup") await cleanup();
else throw new Error("Expected prepare or cleanup");

async function prepare() {
  if (await exists(marker)) await cleanup();
  if (await exists(target))
    throw new Error("Refusing to replace an existing package LICENSE");
  await copyFile(source, target, constants.COPYFILE_EXCL);
  await chmod(target, 0o644);
  await writeFile(marker, "generated\n", { flag: "wx", mode: 0o600 });
}

async function cleanup() {
  if (!(await exists(marker))) return;
  const [expected, actual] = await Promise.all([
    readFile(source),
    readFile(target),
  ]);
  if (!expected.equals(actual))
    throw new Error("Refusing to remove a modified package LICENSE");
  await rm(target);
  await rm(marker);
}

async function exists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}
