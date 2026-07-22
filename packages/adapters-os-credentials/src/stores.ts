import { createHash } from "node:crypto";

import { credentialUnavailable } from "./errors.js";
import {
  NodeChildProcessRunner,
  type ChildProcessRequest,
  type ChildProcessResult,
  type ChildProcessRunner,
} from "./process.js";

const MAX_SECRET_BYTES = 64 * 1_024;
const MAX_KEYCHAIN_PROMPT_BYTES = 120;
const KEYCHAIN_CHUNK_BYTES = 96;
const MAX_KEYCHAIN_CHUNKS = 1_024;
// libsecret's Secret Service transport has an 8 KiB item boundary. Keep one
// byte for its terminating NUL and send the payload exactly as supplied.
const MAX_SECRET_SERVICE_BYTES = 8_191;
const SERVICE = "memory-cortex";
const MACOS_SECURITY_COMMAND = "/usr/bin/security";
const LINUX_SECRET_TOOL_COMMAND = "/usr/bin/secret-tool";

export interface PersistentCredentialPort {
  put(key: string, value: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  /** Returns null only for a confirmed absent item; backend failures still reject. */
  getOptional?(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

export class MacOsKeychainCredentialStore implements PersistentCredentialPort {
  constructor(private readonly runner: ChildProcessRunner) {}

  async put(key: string, value: Uint8Array): Promise<void> {
    assertKey(key);
    assertSecret(value, MAX_SECRET_BYTES);
    const copy = Uint8Array.from(value);
    try {
      if (copy.byteLength <= MAX_KEYCHAIN_PROMPT_BYTES) {
        // A previous large value is represented by a manifest plus chunk
        // accounts. Remove that representation before publishing the direct
        // value so a later missing direct item can never resurrect the old
        // credential through the chunk fallback path.
        await deleteChunkedKeychainAccounts(this.runner, key);
        await writeKeychainAccount(this.runner, key, copy);
        return;
      }

      await this.delete(key);
      const encoded = Buffer.from(copy).toString("base64url");
      const chunks = splitKeychainChunks(encoded);
      const hash = createHash("sha256").update(copy).digest("hex");
      const prefix = keychainPrefix(key);
      const pending = keychainManifest("p", chunks.length, copy.length, hash);
      const ready = keychainManifest("r", chunks.length, copy.length, hash);
      try {
        await writeKeychainAccount(this.runner, `${prefix}.manifest`, pending);
        for (let index = 0; index < chunks.length; index += 1) {
          const bytes = new TextEncoder().encode(chunks[index]);
          try {
            await writeKeychainAccount(
              this.runner,
              keychainPart(prefix, index),
              bytes,
            );
          } finally {
            bytes.fill(0);
          }
        }
        await writeKeychainAccount(this.runner, `${prefix}.manifest`, ready);
      } catch {
        await this.delete(key).catch(() => undefined);
        throw credentialUnavailable();
      } finally {
        pending.fill(0);
        ready.fill(0);
      }
    } finally {
      copy.fill(0);
    }
  }

  async get(key: string): Promise<Uint8Array> {
    const value = await this.getOptional(key);
    if (value === null) throw credentialUnavailable();
    return value;
  }

  async getOptional(key: string): Promise<Uint8Array | null> {
    assertKey(key);
    const direct = await readKeychainAccount(this.runner, key);
    if (direct !== null) {
      if (direct.byteLength < 8) {
        direct.fill(0);
        throw credentialUnavailable();
      }
      return direct;
    }

    const prefix = keychainPrefix(key);
    const manifestBytes = await readKeychainAccount(
      this.runner,
      `${prefix}.manifest`,
    );
    if (manifestBytes === null) return null;
    let manifest: KeychainManifest;
    try {
      manifest = parseKeychainManifest(manifestBytes);
    } finally {
      manifestBytes.fill(0);
    }
    if (manifest.s !== "r") throw credentialUnavailable();
    const encodedParts: string[] = [];
    for (let index = 0; index < manifest.n; index += 1) {
      const part = await readKeychainAccount(
        this.runner,
        keychainPart(prefix, index),
      );
      if (part === null) throw credentialUnavailable();
      try {
        const text = new TextDecoder("ascii", { fatal: true }).decode(part);
        if (!/^[A-Za-z0-9_-]{1,120}$/u.test(text))
          throw credentialUnavailable();
        encodedParts.push(text);
      } finally {
        part.fill(0);
      }
    }
    const encoded = encodedParts.join("");
    const decoded = Buffer.from(encoded, "base64url");
    if (
      decoded.byteLength !== manifest.l ||
      decoded.toString("base64url") !== encoded ||
      createHash("sha256").update(decoded).digest("hex") !== manifest.h
    ) {
      decoded.fill(0);
      throw credentialUnavailable();
    }
    const result = Uint8Array.from(decoded);
    decoded.fill(0);
    return result;
  }

  async delete(key: string): Promise<void> {
    assertKey(key);
    await deleteChunkedKeychainAccounts(this.runner, key);
    await deleteKeychainAccount(this.runner, key);
  }
}

interface KeychainManifest {
  readonly v: 2;
  readonly s: "p" | "r";
  readonly n: number;
  readonly l: number;
  readonly h: string;
}

async function deleteChunkedKeychainAccounts(
  runner: ChildProcessRunner,
  key: string,
): Promise<void> {
  const prefix = keychainPrefix(key);
  const manifestBytes = await readKeychainAccount(runner, `${prefix}.manifest`);
  if (manifestBytes === null) return;
  let manifest: KeychainManifest;
  try {
    manifest = parseKeychainManifest(manifestBytes);
  } finally {
    manifestBytes.fill(0);
  }
  for (let index = 0; index < manifest.n; index += 1)
    await deleteKeychainAccount(runner, keychainPart(prefix, index));
  await deleteKeychainAccount(runner, `${prefix}.manifest`);
}

async function writeKeychainAccount(
  runner: ChildProcessRunner,
  account: string,
  value: Uint8Array,
): Promise<void> {
  if (
    value.byteLength < 1 ||
    value.byteLength > MAX_KEYCHAIN_PROMPT_BYTES ||
    value.includes(0) ||
    value.includes(10) ||
    value.includes(13)
  )
    throw credentialUnavailable();
  const prompt = new Uint8Array(value.byteLength * 2 + 2);
  prompt.set(value, 0);
  prompt[value.byteLength] = 10;
  prompt.set(value, value.byteLength + 1);
  prompt[prompt.byteLength - 1] = 10;
  try {
    requireCredentialSuccess(
      await runCredentialCommand(runner, {
        command: MACOS_SECURITY_COMMAND,
        args: [
          "add-generic-password",
          "-U",
          "-s",
          SERVICE,
          "-a",
          account,
          "-w",
        ],
        stdin: prompt,
      }),
    );
  } finally {
    prompt.fill(0);
  }
}

async function readKeychainAccount(
  runner: ChildProcessRunner,
  account: string,
): Promise<Uint8Array | null> {
  const result = await runCredentialCommand(runner, {
    command: MACOS_SECURITY_COMMAND,
    args: ["find-generic-password", "-s", SERVICE, "-a", account, "-w"],
  });
  if (result.exitCode === 44) {
    wipeResult(result);
    return null;
  }
  if (result.exitCode !== 0) {
    wipeResult(result);
    throw credentialUnavailable();
  }
  result.stderr?.fill(0);
  return trimLineEnding(result.stdout, 1);
}

async function deleteKeychainAccount(
  runner: ChildProcessRunner,
  account: string,
): Promise<void> {
  const result = await runCredentialCommand(runner, {
    command: MACOS_SECURITY_COMMAND,
    args: ["delete-generic-password", "-s", SERVICE, "-a", account],
  });
  if (result.exitCode !== 0 && result.exitCode !== 44) {
    wipeResult(result);
    throw credentialUnavailable();
  }
  wipeResult(result);
}

function keychainPrefix(key: string): string {
  return `v2.${createHash("sha256").update(key, "utf8").digest("hex")}`;
}

function keychainPart(prefix: string, index: number): string {
  if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_KEYCHAIN_CHUNKS)
    throw credentialUnavailable();
  return `${prefix}.${index.toString(36).padStart(3, "0")}`;
}

function splitKeychainChunks(encoded: string): readonly string[] {
  const count = Math.ceil(encoded.length / KEYCHAIN_CHUNK_BYTES);
  if (count < 1 || count > MAX_KEYCHAIN_CHUNKS) throw credentialUnavailable();
  const width = Math.ceil(encoded.length / count);
  return Object.freeze(
    Array.from({ length: count }, (_, index) =>
      encoded.slice(index * width, (index + 1) * width),
    ),
  );
}

function keychainManifest(
  state: "p" | "r",
  chunks: number,
  length: number,
  hash: string,
): Uint8Array {
  const value = new TextEncoder().encode(
    JSON.stringify({ v: 2, s: state, n: chunks, l: length, h: hash }),
  );
  if (value.byteLength > MAX_KEYCHAIN_PROMPT_BYTES) {
    value.fill(0);
    throw credentialUnavailable();
  }
  return value;
}

function parseKeychainManifest(bytes: Uint8Array): KeychainManifest {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
  } catch {
    throw credentialUnavailable();
  }
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== "h,l,n,s,v"
  )
    throw credentialUnavailable();
  const manifest = value as Record<string, unknown>;
  if (
    manifest["v"] !== 2 ||
    (manifest["s"] !== "p" && manifest["s"] !== "r") ||
    !Number.isSafeInteger(manifest["n"]) ||
    (manifest["n"] as number) < 1 ||
    (manifest["n"] as number) > MAX_KEYCHAIN_CHUNKS ||
    !Number.isSafeInteger(manifest["l"]) ||
    (manifest["l"] as number) < 8 ||
    (manifest["l"] as number) > MAX_SECRET_BYTES ||
    typeof manifest["h"] !== "string" ||
    !/^[a-f0-9]{64}$/u.test(manifest["h"])
  )
    throw credentialUnavailable();
  return manifest as unknown as KeychainManifest;
}

export class LinuxSecretServiceCredentialStore implements PersistentCredentialPort {
  constructor(private readonly runner: ChildProcessRunner) {}

  async put(key: string, value: Uint8Array): Promise<void> {
    assertKey(key);
    assertSecret(value, MAX_SECRET_SERVICE_BYTES);
    const copy = Uint8Array.from(value);
    try {
      const result = await runCredentialCommand(this.runner, {
        command: LINUX_SECRET_TOOL_COMMAND,
        args: [
          "store",
          `--label=Memory Cortex ${key}`,
          "service",
          SERVICE,
          "account",
          key,
        ],
        stdin: copy,
      });
      requireCredentialSuccess(result);
    } finally {
      copy.fill(0);
    }
  }

  async get(key: string): Promise<Uint8Array> {
    const value = await this.getOptional(key);
    if (value === null) throw credentialUnavailable();
    return value;
  }

  async getOptional(key: string): Promise<Uint8Array | null> {
    assertKey(key);
    const result = await runCredentialCommand(this.runner, {
      command: LINUX_SECRET_TOOL_COMMAND,
      args: ["lookup", "service", SERVICE, "account", key],
    });
    if (
      result.exitCode === 1 &&
      result.stdout.byteLength === 0 &&
      (result.stderr?.byteLength ?? 0) === 0
    ) {
      wipeResult(result);
      return null;
    }
    if (result.exitCode !== 0) {
      wipeResult(result);
      throw credentialUnavailable();
    }
    result.stderr?.fill(0);
    return trimLineEnding(result.stdout);
  }

  async delete(key: string): Promise<void> {
    assertKey(key);
    const result = await runCredentialCommand(this.runner, {
      command: LINUX_SECRET_TOOL_COMMAND,
      args: ["clear", "service", SERVICE, "account", key],
    });
    if (result.exitCode !== 0) {
      wipeResult(result);
      throw credentialUnavailable();
    }
    wipeResult(result);
  }
}

export function createPlatformCredentialStore(
  platform: NodeJS.Platform = process.platform,
  runner: ChildProcessRunner = new NodeChildProcessRunner(),
): PersistentCredentialPort {
  if (platform === "darwin") return new MacOsKeychainCredentialStore(runner);
  if (platform === "linux")
    return new LinuxSecretServiceCredentialStore(runner);
  throw credentialUnavailable();
}

function assertKey(key: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key))
    throw credentialUnavailable();
}

function assertSecret(value: Uint8Array, maximumBytes: number): void {
  if (
    value.byteLength < 8 ||
    value.byteLength > maximumBytes ||
    value.includes(0) ||
    value.includes(10) ||
    value.includes(13)
  ) {
    throw credentialUnavailable();
  }
}

function trimLineEnding(value: Uint8Array, minimumBytes = 8): Uint8Array {
  let end = value.byteLength;
  if (end > 0 && value[end - 1] === 10) end -= 1;
  if (end > 0 && value[end - 1] === 13) end -= 1;
  const result = value.slice(0, end);
  value.fill(0);
  if (result.byteLength < minimumBytes) {
    result.fill(0);
    throw credentialUnavailable();
  }
  return result;
}

async function runCredentialCommand(
  runner: ChildProcessRunner,
  request: ChildProcessRequest,
): Promise<ChildProcessResult> {
  try {
    const result = await runner.run(request);
    if (result.stdoutTruncated === true || result.stderrTruncated === true) {
      wipeResult(result);
      throw credentialUnavailable();
    }
    return result;
  } catch {
    throw credentialUnavailable();
  }
}

function requireCredentialSuccess(result: ChildProcessResult): void {
  if (result.exitCode !== 0) {
    wipeResult(result);
    throw credentialUnavailable();
  }
  wipeResult(result);
}

function wipeResult(result: ChildProcessResult): void {
  result.stdout.fill(0);
  result.stderr?.fill(0);
}
