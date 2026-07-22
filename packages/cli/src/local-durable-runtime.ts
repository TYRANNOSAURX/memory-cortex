import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { DurableRuntimeLaunch } from "./durable-runtime.js";
import { cliError } from "./errors.js";

const MAX_BINARY_BYTES = 64 * 1_024 * 1_024;
const MAX_EXTENSION_BYTES = 16 * 1_024 * 1_024;

interface LocalDurableRuntimeReceipt {
  readonly format: "memory-cortex/local-durable-runtime";
  readonly version: 1;
  readonly installId: string;
  readonly executablePath: string;
  readonly platform: NodeJS.Platform;
  readonly architecture: string;
  readonly vectorAsset: string | null;
  readonly files: Readonly<Record<string, string>>;
}

interface HeldMutationLock {
  readonly path: string;
  readonly database: DatabaseSync;
  readonly guard: FileHandle;
  readonly dev: number;
  readonly ino: number;
}

interface OwnedTreeMarker {
  readonly format: "memory-cortex/local-runtime-owned-tree";
  readonly version: 1;
  readonly installId: string;
  readonly purpose: "staging" | "repair-delete" | "uninstall-delete";
  readonly nonce: string;
}

const OWNED_TREE_MARKER = ".mutation-owner.json";
const MUTATION_LOCK_FORMAT = "memory-cortex/local-runtime-mutation-lock";
const MUTATION_LOCK_BUSY_TIMEOUT_MS = 25;
const MAX_MUTATION_LOCK_BUSY_TIMEOUT_MS = 5_000;
const MAX_MUTATION_LOCK_BYTES = 1_024 * 1_024;
const LOCAL_LIFECYCLE_LOCK_STATE = Symbol("local-lifecycle-lock-state");

interface LocalLifecycleLockState {
  readonly installId: string;
  readonly path: string;
  active: boolean;
  mutationActive: boolean;
}

/**
 * An opaque, callback-scoped lease for one local install lifecycle. A lease is
 * path-bound, cannot be reused after its callback returns, and lets durable
 * mutations participate in a wider config/runtime/client/scheduler critical
 * section without acquiring the same SQLite lock twice.
 */
export interface LocalLifecycleLock {
  readonly [LOCAL_LIFECYCLE_LOCK_STATE]: LocalLifecycleLockState;
}

export async function withLocalLifecycleLock<T>(
  options: {
    readonly installId: string;
    readonly stateDirectory: string;
    readonly busyTimeoutMs?: number | undefined;
  },
  operation: (lock: LocalLifecycleLock) => Promise<T>,
): Promise<T> {
  if (
    !safeId(options.installId) ||
    !isAbsolute(options.stateDirectory) ||
    (options.busyTimeoutMs !== undefined &&
      (!Number.isSafeInteger(options.busyTimeoutMs) ||
        options.busyTimeoutMs < 0 ||
        options.busyTimeoutMs > MAX_MUTATION_LOCK_BUSY_TIMEOUT_MS))
  )
    throw cliError("client-config-invalid");
  const stateDirectory = resolve(options.stateDirectory);
  const runtimeParent = join(stateDirectory, "local-runtime");
  await ensureOwnedPrivateDirectory(stateDirectory, true);
  await ensureOwnedPrivateDirectory(runtimeParent, true);
  const path = mutationLockDatabasePath(runtimeParent, options.installId);
  const held = await acquireMutationLock(
    path,
    options.installId,
    options.busyTimeoutMs,
  );
  const state: LocalLifecycleLockState = {
    installId: options.installId,
    path,
    active: true,
    mutationActive: false,
  };
  const lock: LocalLifecycleLock = Object.freeze({
    [LOCAL_LIFECYCLE_LOCK_STATE]: state,
  });
  try {
    return await operation(lock);
  } finally {
    state.active = false;
    await releaseMutationLock(held);
  }
}

/**
 * Owns the local runtime binary and its native sqlite-vec extension. Client
 * registrations therefore survive package-manager and npx cache cleanup.
 */
export class LocalDurableRuntimeInstaller {
  readonly #stateDirectory: string;
  readonly #runtimeParent: string;
  readonly #directory: string;
  readonly #assetDirectory: string;
  readonly #receiptPath: string;
  readonly #stagingDirectory: string;
  readonly #repairBackupDirectory: string;
  readonly #uninstallTombstoneDirectory: string;
  readonly #mutationLockDatabasePath: string;
  readonly #vectorAsset: string | null;

  constructor(
    private readonly options: {
      readonly installId: string;
      readonly stateDirectory: string;
      readonly sourceScript: string;
      readonly executablePath: string;
      readonly platform?: NodeJS.Platform | undefined;
      readonly architecture?: string | undefined;
      readonly sourceVectorExtension?: string | undefined;
      readonly includeVectorExtension?: boolean | undefined;
    },
  ) {
    if (
      !safeId(options.installId) ||
      !isAbsolute(options.stateDirectory) ||
      !isAbsolute(options.sourceScript) ||
      !isAbsolute(options.executablePath)
    ) {
      throw cliError("client-config-invalid");
    }
    const platform = options.platform ?? process.platform;
    const architecture = options.architecture ?? process.arch;
    this.#vectorAsset =
      options.includeVectorExtension === false
        ? null
        : vectorAssetName(platform, architecture);
    if (
      options.sourceVectorExtension !== undefined &&
      !isAbsolute(options.sourceVectorExtension)
    )
      throw cliError("deployment-unavailable");
    this.#stateDirectory = resolve(options.stateDirectory);
    this.#runtimeParent = join(this.#stateDirectory, "local-runtime");
    this.#directory = join(this.#runtimeParent, options.installId);
    this.#assetDirectory = join(this.#directory, "assets");
    this.#receiptPath = join(this.#directory, "receipt.json");
    this.#stagingDirectory = join(
      this.#runtimeParent,
      `.${options.installId}.staging`,
    );
    this.#repairBackupDirectory = join(
      this.#runtimeParent,
      `.${options.installId}.repair-previous`,
    );
    this.#uninstallTombstoneDirectory = join(
      this.#runtimeParent,
      `.${options.installId}.uninstalling`,
    );
    this.#mutationLockDatabasePath = mutationLockDatabasePath(
      this.#runtimeParent,
      options.installId,
    );
  }

  async install(lock?: LocalLifecycleLock): Promise<DurableRuntimeLaunch> {
    await this.#prepareParents(true);
    return this.#withMutationLock(lock, () => this.#write(false));
  }

  async repair(lock?: LocalLifecycleLock): Promise<DurableRuntimeLaunch> {
    await this.#prepareParents(true);
    return this.#withMutationLock(lock, () => this.#write(true));
  }

  /**
   * Updates an already-owned runtime while allowing only its Node launcher to
   * change. This is intentionally separate from repair: an ambient repair must
   * never adopt a different executable, while the explicit update lifecycle
   * may move between approved Node 22 distributions (for example the signed
   * app bundle and the reviewed npm package runner).
   */
  async update(lock?: LocalLifecycleLock): Promise<DurableRuntimeLaunch> {
    await this.#prepareParents(true);
    return this.#withMutationLock(lock, () => this.#write(true, true));
  }

  launch(): DurableRuntimeLaunch {
    return Object.freeze({
      command: this.options.executablePath,
      argsPrefix: Object.freeze([join(this.#directory, "bin.js")] as const),
    });
  }

  vectorExtensionPath(): string {
    if (this.#vectorAsset === null) throw cliError("deployment-unavailable");
    return join(this.#assetDirectory, this.#vectorAsset);
  }

  async verify(): Promise<boolean> {
    try {
      await this.#prepareParents(false);
      const receipt = await readReceipt(this.#receiptPath);
      if (receipt === null || !this.#sameIdentity(receipt)) return false;
      return await this.#verifyTree(this.#directory, receipt);
    } catch {
      return false;
    }
  }

  /**
   * Verifies owned runtime assets independently of the current launcher path.
   * The signed macOS app runs its bundled Node executable but may safely reuse
   * the installed architecture-specific vector extension after this check.
   */
  async verifyOwnedAssets(): Promise<boolean> {
    try {
      await this.#prepareParents(false);
      const receipt = await readReceipt(this.#receiptPath);
      if (receipt === null || !this.#sameAssetIdentity(receipt)) return false;
      return await this.#verifyTree(this.#directory, receipt, false, true);
    } catch {
      return false;
    }
  }

  async uninstall(lock?: LocalLifecycleLock): Promise<void> {
    if (!(await exists(this.#stateDirectory))) return;
    await this.#prepareParents(false);
    await this.#withMutationLock(lock, async () => {
      await this.#recoverInterruptedUninstall();
      await this.#recoverInterruptedRepair();
      const receipt = await readReceipt(this.#receiptPath);
      if (receipt === null) return;
      if (!this.#sameIdentity(receipt) || !(await this.verify()))
        throw cliError("client-config-conflict");
      await assertAbsent(this.#uninstallTombstoneDirectory);
      await rename(this.#directory, this.#uninstallTombstoneDirectory);
      await syncDirectory(this.#runtimeParent);
      await writeOwnedTreeMarker(
        this.#uninstallTombstoneDirectory,
        this.options.installId,
        "uninstall-delete",
      );
      await this.#deleteMarkedOwnedTree(
        this.#uninstallTombstoneDirectory,
        "uninstall-delete",
      );
    });
  }

  async #write(
    repair: boolean,
    allowExecutableRebind = false,
  ): Promise<DurableRuntimeLaunch> {
    await this.#recoverInterruptedUninstall(allowExecutableRebind);
    await this.#recoverInterruptedRepair(allowExecutableRebind);
    await this.#recoverOrCleanStaging(allowExecutableRebind);
    const prior = await readReceipt(this.#receiptPath);
    if (
      prior !== null &&
      !this.#matchesOperationIdentity(prior, allowExecutableRebind)
    )
      throw cliError("client-config-conflict");
    if (prior !== null && !repair) {
      if (await this.verify()) return this.launch();
      throw cliError("client-config-invalid");
    }
    if (prior === null && (await exists(this.#directory))) {
      // A final directory without its ownership receipt is never adopted.
      throw cliError("client-config-conflict");
    }
    const sources = new Map<string, string>([
      ["bin.js", await realpath(this.options.sourceScript)],
    ]);
    if (this.#vectorAsset !== null) {
      const sourceVectorExtension =
        this.options.sourceVectorExtension ??
        (await import("sqlite-vec")).getLoadablePath();
      sources.set(
        `assets/${this.#vectorAsset}`,
        await realpath(sourceVectorExtension),
      );
    }
    const bytes = new Map<string, Uint8Array>();
    const hashes: Record<string, string> = {};
    for (const [relative, source] of sources) {
      const content = await readSafeFile(
        source,
        relative === "bin.js" ? MAX_BINARY_BYTES : MAX_EXTENSION_BYTES,
      );
      bytes.set(relative, content);
      hashes[relative] = sha256(content);
    }
    const receipt = this.#createReceipt(hashes);
    if (prior !== null) {
      await this.#assertRepairableTree(
        this.#directory,
        prior,
        allowExecutableRebind,
      );
      await this.#repairAtomically(
        bytes,
        receipt,
        prior,
        allowExecutableRebind,
      );
    } else {
      await this.#buildCompleteTree(this.#stagingDirectory, bytes, receipt);
      try {
        await assertAbsent(this.#directory);
        await rename(this.#stagingDirectory, this.#directory);
        await syncDirectory(this.#runtimeParent);
      } catch (error) {
        await rm(this.#stagingDirectory, {
          recursive: true,
          force: true,
        }).catch(() => undefined);
        if (error instanceof Error && error.name === "CliRuntimeError")
          throw error;
        throw cliError("state-write-failed", true);
      }
    }
    if (!(await this.verify())) throw cliError("client-config-invalid");
    return this.launch();
  }

  #createReceipt(
    files: Readonly<Record<string, string>>,
  ): LocalDurableRuntimeReceipt {
    return {
      format: "memory-cortex/local-durable-runtime",
      version: 1,
      installId: this.options.installId,
      executablePath: this.options.executablePath,
      platform: this.options.platform ?? process.platform,
      architecture: this.options.architecture ?? process.arch,
      vectorAsset: this.#vectorAsset,
      files,
    };
  }

  async #prepareParents(create: boolean): Promise<void> {
    await ensureOwnedPrivateDirectory(this.#stateDirectory, create);
    await ensureOwnedPrivateDirectory(this.#runtimeParent, create);
  }

  async #withMutationLock<T>(
    lease: LocalLifecycleLock | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (lease !== undefined) {
      const state = lease[LOCAL_LIFECYCLE_LOCK_STATE];
      if (
        state === undefined ||
        !state.active ||
        state.mutationActive ||
        state.installId !== this.options.installId ||
        state.path !== this.#mutationLockDatabasePath
      )
        throw cliError("client-config-conflict");
      state.mutationActive = true;
      try {
        return await operation();
      } finally {
        state.mutationActive = false;
      }
    }
    const lock = await acquireMutationLock(
      this.#mutationLockDatabasePath,
      this.options.installId,
    );
    try {
      return await operation();
    } finally {
      await releaseMutationLock(lock);
    }
  }

  async #buildCompleteTree(
    root: string,
    bytes: ReadonlyMap<string, Uint8Array>,
    receipt: LocalDurableRuntimeReceipt,
  ): Promise<void> {
    await assertAbsent(root);
    try {
      await mkdir(root, { mode: 0o700 });
      await chmod(root, 0o700);
      await writeOwnedTreeMarker(root, this.options.installId, "staging");
      const assets = join(root, "assets");
      await mkdir(assets, { mode: 0o700 });
      await chmod(assets, 0o700);
      for (const [relative, content] of bytes) {
        await writeAtomic(
          this.#ownedPathAt(root, relative),
          content,
          relative === "bin.js" ? 0o700 : 0o600,
        );
      }
      await writeAtomic(
        join(root, "receipt.json"),
        receiptBytes(receipt),
        0o600,
      );
      await syncDirectory(assets);
      await syncDirectory(root);
      if (!(await this.#verifyTree(root, receipt, true)))
        throw cliError("client-config-invalid");
      await unlink(join(root, OWNED_TREE_MARKER));
      await syncDirectory(root);
      if (!(await this.#verifyTree(root, receipt)))
        throw cliError("client-config-invalid");
    } catch (error) {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
      if (error instanceof Error && error.name === "CliRuntimeError")
        throw error;
      throw cliError("state-write-failed", true);
    }
  }

  async #repairAtomically(
    bytes: ReadonlyMap<string, Uint8Array>,
    receipt: LocalDurableRuntimeReceipt,
    prior: LocalDurableRuntimeReceipt,
    allowExecutableRebind: boolean,
  ): Promise<void> {
    await assertAbsent(this.#repairBackupDirectory);
    await this.#buildCompleteTree(this.#stagingDirectory, bytes, receipt);
    // Re-check after staging so drift during a long source copy is never
    // silently replaced.
    await this.#assertRepairableTree(
      this.#directory,
      prior,
      allowExecutableRebind,
    );
    let oldMoved = false;
    try {
      await rename(this.#directory, this.#repairBackupDirectory);
      oldMoved = true;
      await syncDirectory(this.#runtimeParent);
      await rename(this.#stagingDirectory, this.#directory);
      await syncDirectory(this.#runtimeParent);
      if (!(await this.#verifyTree(this.#directory, receipt)))
        throw cliError("client-config-invalid");
      // The new complete tree is now the committed visible state. Cleanup of
      // the recoverable prior tree must never roll it back or make it absent.
      oldMoved = false;
      await writeOwnedTreeMarker(
        this.#repairBackupDirectory,
        this.options.installId,
        "repair-delete",
      );
      await this.#deleteMarkedOwnedTree(
        this.#repairBackupDirectory,
        "repair-delete",
      );
      await syncDirectory(this.#runtimeParent);
    } catch (error) {
      if (oldMoved) await this.#rollbackRepair();
      await rm(this.#stagingDirectory, {
        recursive: true,
        force: true,
      }).catch(() => undefined);
      if (error instanceof Error && error.name === "CliRuntimeError")
        throw error;
      throw cliError("state-write-failed", true);
    }
  }

  async #rollbackRepair(): Promise<void> {
    if (await exists(this.#directory)) {
      if (await exists(this.#stagingDirectory))
        throw cliError("client-config-conflict");
      await rename(this.#directory, this.#stagingDirectory);
    }
    if (await exists(this.#repairBackupDirectory)) {
      await rename(this.#repairBackupDirectory, this.#directory);
      await syncDirectory(this.#runtimeParent);
    }
  }

  async #recoverInterruptedUninstall(
    allowExecutableRebind = false,
  ): Promise<void> {
    if (!(await exists(this.#uninstallTombstoneDirectory))) return;
    if (await exists(this.#directory)) throw cliError("client-config-conflict");
    await ensureOwnedPrivateDirectory(this.#uninstallTombstoneDirectory, false);
    const entries = await readdir(this.#uninstallTombstoneDirectory);
    if (entries.length === 0) {
      await rmdir(this.#uninstallTombstoneDirectory);
      await syncDirectory(this.#runtimeParent);
      return;
    }
    const marker = join(this.#uninstallTombstoneDirectory, OWNED_TREE_MARKER);
    if (!(await exists(marker))) {
      const receipt = await readReceipt(
        join(this.#uninstallTombstoneDirectory, "receipt.json"),
      );
      if (
        receipt === null ||
        !this.#matchesOperationIdentity(receipt, allowExecutableRebind) ||
        !(await this.#verifyTree(
          this.#uninstallTombstoneDirectory,
          receipt,
          false,
          allowExecutableRebind,
        ))
      )
        throw cliError("client-config-conflict");
      await writeOwnedTreeMarker(
        this.#uninstallTombstoneDirectory,
        this.options.installId,
        "uninstall-delete",
      );
    }
    await this.#deleteMarkedOwnedTree(
      this.#uninstallTombstoneDirectory,
      "uninstall-delete",
    );
  }

  async #deleteMarkedOwnedTree(
    root: string,
    purpose: "repair-delete" | "uninstall-delete",
  ): Promise<void> {
    await assertOwnedTreeMarker(root, this.options.installId, purpose);
    const allowed = new Set([
      "assets",
      "bin.js",
      "receipt.json",
      OWNED_TREE_MARKER,
    ]);
    if ((await readdir(root)).some((name) => !allowed.has(name)))
      throw cliError("client-config-conflict");
    const assets = join(root, "assets");
    if (await exists(assets)) {
      await ensureOwnedPrivateDirectory(assets, false);
      const assetEntries = await readdir(assets);
      if (
        assetEntries.some(
          (name) => this.#vectorAsset === null || name !== this.#vectorAsset,
        )
      )
        throw cliError("client-config-conflict");
      if (this.#vectorAsset !== null && assetEntries.length === 1) {
        const asset = join(assets, this.#vectorAsset);
        await assertPartialOwnedFile(asset, MAX_EXTENSION_BYTES, 0o600);
        await unlink(asset);
      }
      await rmdir(assets);
    }
    for (const [name, maximum, mode] of [
      ["bin.js", MAX_BINARY_BYTES, 0o700],
      ["receipt.json", 64 * 1_024, 0o600],
    ] as const) {
      const path = join(root, name);
      if (await exists(path)) {
        await assertPartialOwnedFile(path, maximum, mode);
        await unlink(path);
      }
    }
    await unlink(join(root, OWNED_TREE_MARKER));
    await rmdir(root);
    await syncDirectory(this.#runtimeParent);
  }

  async #recoverInterruptedRepair(
    allowExecutableRebind = false,
  ): Promise<void> {
    if (!(await exists(this.#repairBackupDirectory))) return;
    await ensureOwnedPrivateDirectory(this.#repairBackupDirectory, false);
    if ((await readdir(this.#repairBackupDirectory)).length === 0) {
      if (!(await exists(this.#directory)))
        throw cliError("client-config-conflict");
      await rmdir(this.#repairBackupDirectory);
      await syncDirectory(this.#runtimeParent);
      return;
    }
    const cleanupMarker = join(this.#repairBackupDirectory, OWNED_TREE_MARKER);
    if (!(await exists(this.#directory))) {
      if (await exists(cleanupMarker)) throw cliError("client-config-conflict");
      const backupReceipt = await readReceipt(
        join(this.#repairBackupDirectory, "receipt.json"),
      );
      if (
        backupReceipt === null ||
        !this.#matchesOperationIdentity(backupReceipt, allowExecutableRebind)
      )
        throw cliError("client-config-conflict");
      await this.#assertRepairableTree(
        this.#repairBackupDirectory,
        backupReceipt,
        allowExecutableRebind,
      );
      await rename(this.#repairBackupDirectory, this.#directory);
      await syncDirectory(this.#runtimeParent);
      return;
    }
    const current = await readReceipt(this.#receiptPath);
    if (
      current === null ||
      !this.#matchesOperationIdentity(current, allowExecutableRebind) ||
      !(await this.#verifyTree(
        this.#directory,
        current,
        false,
        allowExecutableRebind,
      ))
    ) {
      throw cliError("client-config-conflict");
    }
    if (!(await exists(cleanupMarker))) {
      const backupReceipt = await readReceipt(
        join(this.#repairBackupDirectory, "receipt.json"),
      );
      if (
        backupReceipt === null ||
        !this.#matchesOperationIdentity(backupReceipt, allowExecutableRebind)
      )
        throw cliError("client-config-conflict");
      await this.#assertRepairableTree(
        this.#repairBackupDirectory,
        backupReceipt,
        allowExecutableRebind,
      );
      await writeOwnedTreeMarker(
        this.#repairBackupDirectory,
        this.options.installId,
        "repair-delete",
      );
    }
    await this.#deleteMarkedOwnedTree(
      this.#repairBackupDirectory,
      "repair-delete",
    );
  }

  async #recoverOrCleanStaging(allowExecutableRebind = false): Promise<void> {
    if (!(await exists(this.#stagingDirectory))) return;
    await ensureOwnedPrivateDirectory(this.#stagingDirectory, false);
    const receiptPath = join(this.#stagingDirectory, "receipt.json");
    if (await exists(receiptPath)) {
      const receipt = await readReceipt(receiptPath);
      const hasMarker = await exists(
        join(this.#stagingDirectory, OWNED_TREE_MARKER),
      );
      if (
        receipt === null ||
        !this.#matchesOperationIdentity(receipt, allowExecutableRebind) ||
        !(await this.#verifyTree(
          this.#stagingDirectory,
          receipt,
          hasMarker,
          allowExecutableRebind,
        ))
      ) {
        throw cliError("client-config-conflict");
      }
      if (hasMarker) {
        await unlink(join(this.#stagingDirectory, OWNED_TREE_MARKER));
        await syncDirectory(this.#stagingDirectory);
      }
      if (!(await exists(this.#directory))) {
        await rename(this.#stagingDirectory, this.#directory);
        await syncDirectory(this.#runtimeParent);
        return;
      }
    } else {
      await this.#assertSafePartialStaging();
    }
    await rm(this.#stagingDirectory, { recursive: true });
    await syncDirectory(this.#runtimeParent);
  }

  async #assertSafePartialStaging(): Promise<void> {
    const rootEntries = await readdir(this.#stagingDirectory);
    if (rootEntries.length === 0) return;
    await assertOwnedTreeMarker(
      this.#stagingDirectory,
      this.options.installId,
      "staging",
    );
    if (
      rootEntries.some(
        (name) =>
          !["assets", "bin.js", OWNED_TREE_MARKER].includes(name) &&
          !/^bin\.js\.\d+\.\d+\.tmp$/u.test(name) &&
          !/^receipt\.json\.\d+\.\d+\.tmp$/u.test(name),
      )
    )
      throw cliError("client-config-conflict");
    const assets = join(this.#stagingDirectory, "assets");
    if (await exists(assets)) {
      await ensureOwnedPrivateDirectory(assets, false);
      if (
        (await readdir(assets)).some(
          (name) =>
            this.#vectorAsset === null ||
            (name !== this.#vectorAsset &&
              !new RegExp(
                `^${escapeRegex(this.#vectorAsset)}\\.\\d+\\.\\d+\\.tmp$`,
                "u",
              ).test(name)),
        )
      )
        throw cliError("client-config-conflict");
    }
    if (await exists(join(this.#stagingDirectory, "bin.js")))
      await hashOwnedFile(
        join(this.#stagingDirectory, "bin.js"),
        MAX_BINARY_BYTES,
        0o700,
      );
    if (
      this.#vectorAsset !== null &&
      (await exists(join(assets, this.#vectorAsset)))
    )
      await hashOwnedFile(
        join(assets, this.#vectorAsset),
        MAX_EXTENSION_BYTES,
        0o600,
      );
    for (const name of rootEntries) {
      if (/^(?:bin\.js|receipt\.json)\.\d+\.\d+\.tmp$/u.test(name))
        await assertPartialOwnedFile(
          join(this.#stagingDirectory, name),
          name.startsWith("bin.js") ? MAX_BINARY_BYTES : 64 * 1_024,
          name.startsWith("bin.js") ? 0o700 : 0o600,
        );
    }
    if (await exists(assets)) {
      for (const name of await readdir(assets)) {
        if (name !== this.#vectorAsset)
          await assertPartialOwnedFile(
            join(assets, name),
            MAX_EXTENSION_BYTES,
            0o600,
          );
      }
    }
  }

  async #assertRepairableTree(
    root: string,
    receipt: LocalDurableRuntimeReceipt,
    allowExecutableRebind = false,
  ): Promise<void> {
    await ensureOwnedPrivateDirectory(root, false);
    const entries = await readdir(root);
    if (
      !entries.includes("receipt.json") ||
      entries.some(
        (name) => !["assets", "bin.js", "receipt.json"].includes(name),
      )
    )
      throw cliError("client-config-conflict");
    const actualReceipt = await readReceipt(join(root, "receipt.json"));
    if (
      actualReceipt === null ||
      !sameReceipt(actualReceipt, receipt) ||
      !this.#matchesOperationIdentity(actualReceipt, allowExecutableRebind)
    )
      throw cliError("client-config-conflict");
    const assets = join(root, "assets");
    if (await exists(assets)) {
      await ensureOwnedPrivateDirectory(assets, false);
      if (
        (await readdir(assets)).some(
          (name) => this.#vectorAsset === null || name !== this.#vectorAsset,
        )
      )
        throw cliError("client-config-conflict");
    }
    for (const [relative, expected] of Object.entries(receipt.files)) {
      const current = await hashOwnedFileIfPresent(
        this.#ownedPathAt(root, relative),
        relative === "bin.js" ? MAX_BINARY_BYTES : MAX_EXTENSION_BYTES,
        relative === "bin.js" ? 0o700 : 0o600,
      );
      if (current !== null && current !== expected)
        throw cliError("client-config-conflict");
    }
  }

  async #verifyTree(
    root: string,
    expectedReceipt: LocalDurableRuntimeReceipt,
    allowStagingMarker = false,
    launcherIndependent = false,
  ): Promise<boolean> {
    try {
      await ensureOwnedPrivateDirectory(root, false);
      const assets = join(root, "assets");
      await ensureOwnedPrivateDirectory(assets, false);
      if (
        (await readdir(root)).sort().join(",") !==
          [
            ...(allowStagingMarker ? [OWNED_TREE_MARKER] : []),
            "assets",
            "bin.js",
            "receipt.json",
          ]
            .sort()
            .join(",") ||
        (await readdir(assets)).sort().join(",") !== (this.#vectorAsset ?? "")
      )
        return false;
      if (allowStagingMarker)
        await assertOwnedTreeMarker(root, this.options.installId, "staging");
      const actualReceipt = await readReceipt(join(root, "receipt.json"));
      if (
        actualReceipt === null ||
        !(launcherIndependent
          ? this.#sameAssetIdentity(actualReceipt)
          : this.#sameIdentity(actualReceipt)) ||
        !sameReceipt(actualReceipt, expectedReceipt)
      )
        return false;
      for (const [relative, expected] of Object.entries(actualReceipt.files)) {
        if (
          (await hashOwnedFile(
            this.#ownedPathAt(root, relative),
            relative === "bin.js" ? MAX_BINARY_BYTES : MAX_EXTENSION_BYTES,
            relative === "bin.js" ? 0o700 : 0o600,
          )) !== expected
        )
          return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  #sameIdentity(receipt: LocalDurableRuntimeReceipt): boolean {
    return (
      this.#sameAssetIdentity(receipt) &&
      receipt.executablePath === this.options.executablePath
    );
  }

  #matchesOperationIdentity(
    receipt: LocalDurableRuntimeReceipt,
    allowExecutableRebind: boolean,
  ): boolean {
    return allowExecutableRebind
      ? this.#sameAssetIdentity(receipt)
      : this.#sameIdentity(receipt);
  }

  #sameAssetIdentity(receipt: LocalDurableRuntimeReceipt): boolean {
    return (
      receipt.installId === this.options.installId &&
      receipt.platform === (this.options.platform ?? process.platform) &&
      receipt.architecture === (this.options.architecture ?? process.arch) &&
      receipt.vectorAsset === this.#vectorAsset
    );
  }

  #ownedPathAt(root: string, relative: string): string {
    if (relative === "bin.js") return join(root, relative);
    if (
      this.#vectorAsset !== null &&
      relative === `assets/${this.#vectorAsset}`
    )
      return join(root, relative);
    throw cliError("client-config-invalid");
  }
}

export function vectorAssetName(
  platform: NodeJS.Platform,
  architecture: string,
): string {
  const supported =
    (platform === "darwin" &&
      (architecture === "arm64" || architecture === "x64")) ||
    (platform === "linux" &&
      (architecture === "arm64" || architecture === "x64")) ||
    (platform === "win32" && architecture === "x64");
  if (!supported) throw cliError("deployment-unavailable");
  return platform === "win32"
    ? "vec0.dll"
    : platform === "darwin"
      ? "vec0.dylib"
      : "vec0.so";
}

function mutationLockDatabasePath(
  runtimeParent: string,
  installId: string,
): string {
  return join(runtimeParent, `.${installId}.mutation-lock.sqlite`);
}

async function acquireMutationLock(
  path: string,
  installId: string,
  busyTimeoutMs = MUTATION_LOCK_BUSY_TIMEOUT_MS,
): Promise<HeldMutationLock> {
  const guard = await openMutationLockDatabase(path);
  const metadata = await guard.stat();
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(path, {
      open: true,
      readOnly: false,
      allowExtension: false,
    });
    database.exec(`
      PRAGMA busy_timeout = ${busyTimeoutMs};
      PRAGMA journal_mode = DELETE;
      PRAGMA trusted_schema = OFF;
      BEGIN EXCLUSIVE;
    `);
    database.exec(`
      CREATE TABLE IF NOT EXISTS mutation_lock_identity (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        format TEXT NOT NULL,
        version INTEGER NOT NULL,
        install_id TEXT NOT NULL
      ) STRICT;
    `);
    const identity = database
      .prepare(
        `SELECT format, version, install_id AS installId
           FROM mutation_lock_identity
          WHERE singleton = 1`,
      )
      .get();
    if (identity === undefined) {
      database
        .prepare(
          `INSERT INTO mutation_lock_identity
             (singleton, format, version, install_id)
           VALUES (1, ?, 1, ?)`,
        )
        .run(MUTATION_LOCK_FORMAT, installId);
    } else if (
      !record(identity) ||
      identity["format"] !== MUTATION_LOCK_FORMAT ||
      identity["version"] !== 1 ||
      identity["installId"] !== installId
    ) {
      throw cliError("client-config-conflict");
    }
    const current = await lstat(path);
    if (
      !validMutationLockMetadata(current) ||
      current.dev !== metadata.dev ||
      current.ino !== metadata.ino
    )
      throw cliError("client-config-conflict");
    return { path, database, guard, dev: metadata.dev, ino: metadata.ino };
  } catch (error) {
    try {
      database?.exec("ROLLBACK");
    } catch {
      // Closing the SQLite connection below still releases every OS lock.
    }
    try {
      database?.close();
    } catch {
      // The original acquisition error is more useful to the caller.
    }
    await guard.close().catch(() => undefined);
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    if (sqliteLockConflict(error)) throw cliError("state-busy", true);
    if (sqliteFailure(error)) throw cliError("client-config-conflict");
    throw cliError("state-write-failed", true);
  }
}

async function releaseMutationLock(lock: HeldMutationLock): Promise<void> {
  let releaseFailed = false;
  try {
    const current = await lstat(lock.path);
    if (
      !validMutationLockMetadata(current) ||
      current.dev !== lock.dev ||
      current.ino !== lock.ino
    )
      throw cliError("client-config-conflict");
    lock.database.exec("COMMIT");
  } catch {
    releaseFailed = true;
    try {
      lock.database.exec("ROLLBACK");
    } catch {
      // close() is the final crash-safe lock release even after SQL failure.
    }
  } finally {
    try {
      lock.database.close();
    } catch {
      releaseFailed = true;
    }
    await lock.guard.close().catch(() => {
      releaseFailed = true;
    });
  }
  if (releaseFailed) throw cliError("state-write-failed", true);
  await syncDirectory(dirname(lock.path));
}

async function openMutationLockDatabase(path: string): Promise<FileHandle> {
  let guard: FileHandle | undefined;
  try {
    try {
      guard = await open(
        path,
        constants.O_RDWR |
          constants.O_CREAT |
          constants.O_EXCL |
          noFollowFlag(),
        0o600,
      );
      await guard.chmod(0o600);
      await guard.sync();
      await syncDirectory(dirname(path));
    } catch (error) {
      if (!nodeError(error, "EEXIST")) throw error;
      guard = await open(path, constants.O_RDWR | noFollowFlag());
    }
    const metadata = await guard.stat();
    const current = await lstat(path);
    if (
      !validMutationLockMetadata(metadata) ||
      !validMutationLockMetadata(current) ||
      current.dev !== metadata.dev ||
      current.ino !== metadata.ino
    )
      throw cliError("client-config-conflict");
    return guard;
  } catch (error) {
    await guard?.close().catch(() => undefined);
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    throw cliError("state-write-failed", true);
  }
}

function validMutationLockMetadata(metadata: {
  isFile(): boolean;
  isSymbolicLink(): boolean;
  readonly size: number;
  readonly mode: number;
  readonly uid: number;
  readonly nlink: number;
}): boolean {
  const uid = process.getuid?.();
  return (
    metadata.isFile() &&
    !metadata.isSymbolicLink() &&
    metadata.size <= MAX_MUTATION_LOCK_BYTES &&
    (!unixFilesystem() ||
      ((metadata.mode & 0o777) === 0o600 &&
        metadata.nlink === 1 &&
        (uid === undefined || metadata.uid === uid)))
  );
}

function sqliteLockConflict(error: unknown): boolean {
  return (
    record(error) &&
    error["code"] === "ERR_SQLITE_ERROR" &&
    (error["errcode"] === 5 || error["errcode"] === 6)
  );
}

function sqliteFailure(error: unknown): boolean {
  return record(error) && error["code"] === "ERR_SQLITE_ERROR";
}

async function readReceipt(
  path: string,
): Promise<LocalDurableRuntimeReceipt | null> {
  let bytes: Uint8Array;
  try {
    bytes = await readSafeFile(path, 64 * 1_024, 0o600);
  } catch (error) {
    if (nodeError(error, "ENOENT")) return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf8", { fatal: true }).decode(bytes),
    ) as unknown;
  } catch {
    throw cliError("client-config-invalid");
  }
  if (
    !record(value) ||
    Object.keys(value).sort().join(",") !==
      "architecture,executablePath,files,format,installId,platform,vectorAsset,version" ||
    value["format"] !== "memory-cortex/local-durable-runtime" ||
    value["version"] !== 1 ||
    !safeId(value["installId"]) ||
    !isAbsoluteValue(value["executablePath"]) ||
    typeof value["platform"] !== "string" ||
    typeof value["architecture"] !== "string" ||
    (value["vectorAsset"] !== null &&
      typeof value["vectorAsset"] !== "string") ||
    !record(value["files"]) ||
    Object.values(value["files"]).some(
      (hash) =>
        typeof hash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(hash),
    )
  ) {
    throw cliError("client-config-invalid");
  }
  const files = value["files"];
  if (
    Object.keys(files).sort().join(",") !==
    [
      "bin.js",
      ...(typeof value["vectorAsset"] === "string"
        ? [`assets/${value["vectorAsset"]}`]
        : []),
    ]
      .sort()
      .join(",")
  ) {
    throw cliError("client-config-invalid");
  }
  return value as unknown as LocalDurableRuntimeReceipt;
}

function receiptBytes(receipt: LocalDurableRuntimeReceipt): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(receipt, null, 2)}\n`);
}

function sameReceipt(
  left: LocalDurableRuntimeReceipt,
  right: LocalDurableRuntimeReceipt,
): boolean {
  const leftFiles = Object.entries(left.files).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const rightFiles = Object.entries(right.files).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return (
    left.format === right.format &&
    left.version === right.version &&
    left.installId === right.installId &&
    left.executablePath === right.executablePath &&
    left.platform === right.platform &&
    left.architecture === right.architecture &&
    left.vectorAsset === right.vectorAsset &&
    leftFiles.length === rightFiles.length &&
    leftFiles.every(
      ([path, hash], index) =>
        path === rightFiles[index]?.[0] && hash === rightFiles[index]?.[1],
    )
  );
}

async function ensureOwnedPrivateDirectory(
  path: string,
  create: boolean,
): Promise<void> {
  let created = false;
  try {
    await lstat(path);
  } catch (error) {
    if (!nodeError(error, "ENOENT") || !create)
      throw cliError("client-config-conflict");
    const parent = dirname(path);
    const parentMetadata = await lstat(parent).catch(() => undefined);
    if (
      parentMetadata === undefined ||
      !parentMetadata.isDirectory() ||
      parentMetadata.isSymbolicLink() ||
      (unixFilesystem() && (await realpath(parent)) !== resolve(parent))
    )
      throw cliError("client-config-conflict");
    try {
      await mkdir(path, { mode: 0o700 });
      created = true;
      await chmod(path, 0o700);
    } catch (error) {
      if (!nodeError(error, "EEXIST"))
        throw cliError("state-write-failed", true);
    }
  }
  const metadata = await lstat(path).catch(() => undefined);
  const uid = process.getuid?.();
  if (
    metadata === undefined ||
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (unixFilesystem() &&
      ((metadata.mode & 0o777) !== 0o700 ||
        (uid !== undefined && metadata.uid !== uid) ||
        (await realpath(path)) !== resolve(path)))
  ) {
    if (created) await rm(path, { recursive: true, force: true });
    throw cliError("client-config-conflict");
  }
}

async function assertAbsent(path: string): Promise<void> {
  try {
    await lstat(path);
  } catch (error) {
    if (nodeError(error, "ENOENT")) return;
    throw error;
  }
  throw cliError("client-config-conflict");
}

async function syncDirectory(path: string): Promise<void> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | noFollowFlag());
    await handle.sync();
  } catch (error) {
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    throw cliError("state-write-failed", true);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function writeOwnedTreeMarker(
  root: string,
  installId: string,
  purpose: OwnedTreeMarker["purpose"],
): Promise<void> {
  const path = join(root, OWNED_TREE_MARKER);
  const marker: OwnedTreeMarker = {
    format: "memory-cortex/local-runtime-owned-tree",
    version: 1,
    installId,
    purpose,
    nonce: randomUUID(),
  };
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        noFollowFlag(),
      0o600,
    );
    await handle.chmod(0o600);
    await handle.writeFile(`${JSON.stringify(marker, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await syncDirectory(root);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    throw cliError("state-write-failed", true);
  }
}

async function assertOwnedTreeMarker(
  root: string,
  installId: string,
  purpose: OwnedTreeMarker["purpose"],
): Promise<void> {
  const bytes = await readSafeFile(
    join(root, OWNED_TREE_MARKER),
    16 * 1_024,
    0o600,
  );
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
  } catch {
    throw cliError("client-config-conflict");
  }
  if (
    !record(value) ||
    Object.keys(value).sort().join(",") !==
      "format,installId,nonce,purpose,version" ||
    value["format"] !== "memory-cortex/local-runtime-owned-tree" ||
    value["version"] !== 1 ||
    value["installId"] !== installId ||
    value["purpose"] !== purpose ||
    typeof value["nonce"] !== "string" ||
    !/^[a-f0-9-]{36}$/u.test(value["nonce"])
  )
    throw cliError("client-config-conflict");
}

async function assertPartialOwnedFile(
  path: string,
  maximum: number,
  mode: number,
): Promise<void> {
  const metadata = await lstat(path);
  const uid = process.getuid?.();
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.size > maximum ||
    (metadata.mode & 0o777) !== mode ||
    (unixFilesystem() && uid !== undefined && metadata.uid !== uid)
  )
    throw cliError("client-config-conflict");
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

async function readSafeFile(
  path: string,
  maximum: number,
  exactMode?: number | undefined,
): Promise<Uint8Array> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | noFollowFlag());
    const metadata = await handle.stat();
    const uid = process.getuid?.();
    if (
      !metadata.isFile() ||
      metadata.nlink < 1 ||
      metadata.size < 1 ||
      metadata.size > maximum ||
      (unixFilesystem() && uid !== undefined && metadata.uid !== uid) ||
      (exactMode === undefined
        ? (metadata.mode & 0o022) !== 0
        : (metadata.mode & 0o777) !== exactMode)
    ) {
      throw cliError("client-config-invalid");
    }
    const bytes = Buffer.alloc(metadata.size + 1);
    const read = await handle.read(bytes, 0, bytes.byteLength, 0);
    if (read.bytesRead !== metadata.size)
      throw cliError("client-config-invalid");
    const current = await lstat(path);
    if (
      current.isSymbolicLink() ||
      current.dev !== metadata.dev ||
      current.ino !== metadata.ino ||
      current.size !== metadata.size ||
      current.mtimeMs !== metadata.mtimeMs
    )
      throw cliError("client-config-invalid");
    return Uint8Array.from(bytes.subarray(0, read.bytesRead));
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function hashOwnedFile(
  path: string,
  maximum: number,
  exactMode: number,
): Promise<string> {
  return sha256(await readSafeFile(path, maximum, exactMode));
}

async function hashOwnedFileIfPresent(
  path: string,
  maximum: number,
  exactMode: number,
): Promise<string | null> {
  try {
    return await hashOwnedFile(path, maximum, exactMode);
  } catch (error) {
    if (nodeError(error, "ENOENT")) return null;
    throw error;
  }
}

async function writeAtomic(
  path: string,
  bytes: Uint8Array,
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
        noFollowFlag(),
      mode,
    );
    await handle.chmod(mode);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    throw cliError("state-write-failed", true);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (nodeError(error, "ENOENT")) return false;
    throw error;
  }
}

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function noFollowFlag(): number {
  return process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
}

function unixFilesystem(): boolean {
  return process.platform === "darwin" || process.platform === "linux";
}

function safeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)
  );
}

function isAbsoluteValue(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nodeError(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}
