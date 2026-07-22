import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  mkdir,
  lstat,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

import { cliError } from "./errors.js";

const ASSETS = Object.freeze([
  "0001_cloud_runtime.sql",
  "core.bundle.mjs",
  "edge.bundle.mjs",
] as const);
const MAX_RUNTIME_FILE_BYTES = 16 * 1_024 * 1_024;

interface DurableRuntimeReceipt {
  readonly format: "memory-cortex/durable-runtime";
  readonly version: 1;
  readonly installId: string;
  readonly executablePath: string;
  readonly files: Readonly<Record<string, string>>;
}

export interface DurableRuntimeLaunch {
  readonly command: string;
  readonly argsPrefix: readonly [string];
}

/**
 * Owns a per-install copy of the bundled CLI. Registrations never point at the
 * package manager cache or an `npx` extraction directory.
 */
export class DurableRuntimeInstaller {
  readonly #directory: string;
  readonly #receiptPath: string;

  constructor(
    private readonly options: {
      readonly installId: string;
      readonly stateDirectory: string;
      readonly sourceScript: string;
      readonly executablePath: string;
    },
  ) {
    safeId(options.installId);
    if (
      !isAbsolute(options.stateDirectory) ||
      !isAbsolute(options.sourceScript) ||
      !isAbsolute(options.executablePath)
    )
      throw cliError("client-config-invalid");
    this.#directory = join(
      options.stateDirectory,
      "runtime",
      options.installId,
    );
    this.#receiptPath = join(this.#directory, "receipt.json");
  }

  async install(): Promise<DurableRuntimeLaunch> {
    return this.#write(false);
  }

  async repair(): Promise<DurableRuntimeLaunch> {
    return this.#write(true);
  }

  async verify(): Promise<boolean> {
    const receipt = await readReceipt(this.#receiptPath, true);
    if (receipt === null || receipt.installId !== this.options.installId)
      return false;
    if (receipt.executablePath !== this.options.executablePath) return false;
    if (!(await safeDirectory(this.#directory))) return false;
    if (!(await safeDirectory(join(this.#directory, "assets")))) return false;
    const expectedNames = ["assets", "bin.js", "receipt.json"];
    const names = await readdir(this.#directory).catch(() => []);
    if (names.sort().join(",") !== expectedNames.sort().join(",")) return false;
    const assetNames = await readdir(join(this.#directory, "assets")).catch(
      () => [],
    );
    if (assetNames.sort().join(",") !== [...ASSETS].sort().join(","))
      return false;
    for (const [relative, digest] of Object.entries(receipt.files)) {
      const path = runtimeFile(this.#directory, relative);
      if ((await hashFile(path, true)) !== digest) return false;
    }
    return true;
  }

  async uninstall(): Promise<void> {
    const receipt = await readReceipt(this.#receiptPath, true);
    if (receipt === null) return;
    if (receipt.installId !== this.options.installId)
      throw cliError("client-config-conflict");
    if (
      !(await safeDirectory(this.#directory)) ||
      !(await safeDirectory(join(this.#directory, "assets")))
    )
      throw cliError("client-config-conflict");
    const allowed = new Set(["assets", "bin.js", "receipt.json"]);
    const names = await readdir(this.#directory);
    if (names.some((name) => !allowed.has(name)))
      throw cliError("client-config-conflict");
    const assetDirectory = join(this.#directory, "assets");
    const assetNames = await readdir(assetDirectory);
    if (
      assetNames.some(
        (name) => !ASSETS.includes(name as (typeof ASSETS)[number]),
      )
    )
      throw cliError("client-config-conflict");
    for (const relative of Object.keys(receipt.files)) {
      const path = runtimeFile(this.#directory, relative);
      const current = await hashFile(path, true);
      if (current === null) continue;
      if (current !== receipt.files[relative])
        throw cliError("client-config-conflict");
      await rm(path);
    }
    await rm(this.#receiptPath);
    await rmdir(assetDirectory);
    await rmdir(this.#directory);
  }

  launch(): DurableRuntimeLaunch {
    return Object.freeze({
      command: this.options.executablePath,
      argsPrefix: Object.freeze([join(this.#directory, "bin.js")] as const),
    });
  }

  async #write(repair: boolean): Promise<DurableRuntimeLaunch> {
    const prior = await readReceipt(this.#receiptPath, true);
    if (prior !== null && prior.installId !== this.options.installId)
      throw cliError("client-config-conflict");
    if (prior !== null && !repair) {
      if (await this.verify()) return this.launch();
      throw cliError("client-config-invalid");
    }
    if (
      prior !== null &&
      (!(await safeDirectory(this.#directory)) ||
        !(await safeDirectory(join(this.#directory, "assets"))))
    )
      throw cliError("client-config-conflict");
    if (prior === null && (await pathExists(this.#directory))) {
      if (!(await safeDirectory(this.#directory)))
        throw cliError("client-config-conflict");
      const names = await readdir(this.#directory);
      if (names.length > 0) throw cliError("client-config-conflict");
    }
    const sourceScript = await realpath(this.options.sourceScript);
    const sources = new Map<string, string>([["bin.js", sourceScript]]);
    for (const asset of ASSETS)
      sources.set(
        `assets/${asset}`,
        await realpath(join(dirname(sourceScript), "assets", asset)),
      );
    const sourceBytes = new Map<string, Uint8Array>();
    const digests: Record<string, string> = {};
    for (const [relative, source] of sources) {
      const bytes = await readBoundedFile(source);
      sourceBytes.set(relative, bytes);
      digests[relative] = sha256(bytes);
    }
    await mkdir(join(this.#directory, "assets"), {
      recursive: true,
      mode: 0o700,
    });
    await chmod(this.#directory, 0o700);
    await chmod(join(this.#directory, "assets"), 0o700);
    if (prior !== null) {
      for (const [relative, digest] of Object.entries(prior.files)) {
        const destination = runtimeFile(this.#directory, relative);
        if (await pathExists(destination))
          await assertRegularRuntimeFile(destination, digest, true);
      }
    }
    for (const [relative, bytes] of sourceBytes)
      await writeFileAtomic(
        runtimeFile(this.#directory, relative),
        bytes,
        relative === "bin.js" ? 0o700 : 0o600,
      );
    await writeJsonAtomic(this.#receiptPath, {
      format: "memory-cortex/durable-runtime",
      version: 1,
      installId: this.options.installId,
      executablePath: this.options.executablePath,
      files: digests,
    } satisfies DurableRuntimeReceipt);
    if (!(await this.verify())) throw cliError("client-config-invalid");
    return this.launch();
  }
}

function runtimeFile(directory: string, relative: string): string {
  if (relative === "bin.js") return join(directory, relative);
  if (ASSETS.some((asset) => relative === `assets/${asset}`))
    return join(directory, relative);
  throw cliError("client-config-invalid");
}

async function readReceipt(
  path: string,
  missingAllowed: boolean,
): Promise<DurableRuntimeReceipt | null> {
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedFile(path);
  } catch (error) {
    if (missingAllowed && nodeError(error, "ENOENT")) return null;
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    throw cliError("client-config-invalid");
  }
  try {
    const value = JSON.parse(
      new TextDecoder("utf8", { fatal: true }).decode(bytes),
    ) as unknown;
    if (
      !record(value) ||
      Object.keys(value).sort().join(",") !==
        "executablePath,files,format,installId,version" ||
      value["format"] !== "memory-cortex/durable-runtime" ||
      value["version"] !== 1 ||
      !safeIdValue(value["installId"]) ||
      typeof value["executablePath"] !== "string" ||
      !isAbsolute(value["executablePath"]) ||
      !record(value["files"]) ||
      Object.keys(value["files"]).sort().join(",") !==
        ["bin.js", ...ASSETS.map((asset) => `assets/${asset}`)]
          .sort()
          .join(",") ||
      Object.values(value["files"]).some(
        (digest) =>
          typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(digest),
      )
    )
      throw new Error("invalid receipt");
    return value as unknown as DurableRuntimeReceipt;
  } catch {
    throw cliError("client-config-invalid");
  }
}

async function readBoundedFile(path: string): Promise<Uint8Array> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      metadata.size < 1 ||
      metadata.size > MAX_RUNTIME_FILE_BYTES ||
      (metadata.mode & 0o022) !== 0
    )
      throw cliError("client-config-invalid");
    const bytes = Buffer.alloc(metadata.size + 1);
    const read = await handle.read(bytes, 0, bytes.byteLength, 0);
    if (read.bytesRead !== metadata.size)
      throw cliError("client-config-invalid");
    return Uint8Array.from(bytes.subarray(0, read.bytesRead));
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function hashFile(
  path: string,
  missingAllowed: boolean,
): Promise<string | null> {
  try {
    return sha256(await readBoundedFile(path));
  } catch (error) {
    if (missingAllowed && nodeError(error, "ENOENT")) return null;
    throw error;
  }
}

async function assertRegularRuntimeFile(
  path: string,
  digest: string,
  permitDrift: boolean,
): Promise<void> {
  const current = await hashFile(path, false);
  if (!permitDrift && current !== digest)
    throw cliError("client-config-conflict");
}

async function safeDirectory(path: string): Promise<boolean> {
  try {
    const metadata = await lstat(path);
    return metadata.isDirectory() && (metadata.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (nodeError(error, "ENOENT")) return false;
    throw error;
  }
}

async function writeJsonAtomic(
  path: string,
  value: DurableRuntimeReceipt,
): Promise<void> {
  await writeFileAtomic(
    path,
    new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`),
    0o600,
  );
}

async function writeFileAtomic(
  path: string,
  value: Uint8Array,
  mode: number,
): Promise<void> {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  let handle;
  try {
    handle = await open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      mode,
    );
    await handle.writeFile(value);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
    await chmod(path, mode);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    throw cliError("state-write-failed", true);
  }
}

function sha256(value: Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}
function safeId(value: string): void {
  if (!safeIdValue(value)) throw cliError("client-config-invalid");
}
function safeIdValue(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  );
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nodeError(value: unknown, code: string): boolean {
  return value instanceof Error && "code" in value && value.code === code;
}
