import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  MEMORY_CORTEX_INSTRUCTION_MARKERS,
  memoryCortexInstructionBlock,
} from "@memory-cortex/hooks";

import type { ChildProcessRunner } from "./os-credentials.js";
import { cliError } from "./errors.js";
import { requireClaudeHookRouting } from "./claude-hook-routing.js";

const SERVER_PREFIX = "memory-cortex";
const MAX_FILE_BYTES = 2 * 1_024 * 1_024;
const MAX_LOCK_BYTES = 512;
const LOCK_RETRY_COUNT = 100;
const LOCK_RETRY_MILLISECONDS = 50;
const CLAUDE_SETTINGS_MERGE_ATTEMPT_COUNT = 3;
const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreCompact",
  "SessionEnd",
] as const;

interface ClientReceipt {
  readonly format: "memory-cortex/client-registration";
  readonly version: 3;
  readonly installId: string;
  readonly codex: readonly string[];
  readonly claude: readonly string[];
  readonly hookSpaceKey: string;
  readonly runtimeCommand: string;
  readonly runtimeScript: string;
}

export interface ClientRegistrationOptions {
  readonly installId: string;
  readonly spaces: readonly {
    readonly key: string;
    readonly displayName: string;
  }[];
  readonly clients: readonly ("claude-code" | "codex" | "generic-mcp")[];
  readonly runner: ChildProcessRunner;
  readonly receiptPath: string;
  readonly runtimeCommand: string;
  readonly runtimeScript: string;
  /** Claude Code 2.1.x user MCP registry (`~/.claude.json` by default). */
  readonly claudeMcpConfigPath?: string | undefined;
  readonly claudeSettingsPath?: string | undefined;
  readonly instructionPath?: string | undefined;
}

export interface ClaudeHookConvergenceOptions {
  readonly installId: string;
  readonly receiptPath: string;
  readonly claudeSettingsPath: string;
  /** CLI-only MCP startup must not create a settings file that is absent. */
  readonly requireSettingsFile?: boolean | undefined;
}

export function claudeUserConfigPaths(
  homeDirectory: string,
  configuredDirectory?: string | undefined,
  workingDirectory = process.cwd(),
): {
  readonly mcpConfigPath: string;
  readonly settingsPath: string;
} {
  if (!isAbsolute(homeDirectory) || !isAbsolute(workingDirectory))
    throw cliError("client-config-invalid");
  safeRuntimePath(homeDirectory);
  safeRuntimePath(workingDirectory);
  const configured = configuredDirectory?.trim();
  const configDirectory =
    configured === undefined || configured.length === 0
      ? join(homeDirectory, ".claude")
      : isAbsolute(configured)
        ? configured
        : resolve(workingDirectory, configured);
  safeRuntimePath(configDirectory);
  return Object.freeze({
    mcpConfigPath:
      configured === undefined || configured.length === 0
        ? join(homeDirectory, ".claude.json")
        : join(configDirectory, ".claude.json"),
    settingsPath: join(configDirectory, "settings.json"),
  });
}

export async function registerClients(
  options: ClientRegistrationOptions,
): Promise<void> {
  await serializeClientMutation(options.receiptPath, () =>
    registerClientsUnlocked(options),
  );
}

/**
 * Repairs only receipt-owned Claude hooks during an ordinary runtime startup.
 * The clean path performs reads only. A drifted path repeats every proof while
 * holding the same cross-process lock used by explicit client registration.
 */
export async function convergeClaudeHooksIfDrifted(
  options: ClaudeHookConvergenceOptions,
): Promise<void> {
  assertInstallId(options.installId);
  assertAbsoluteConfigPath(options.receiptPath);
  assertAbsoluteConfigPath(options.claudeSettingsPath);
  const receipt = await readHookConvergenceReceipt(options);
  if (receipt === null) return;
  const settings = await readTextFile(options.claudeSettingsPath, true);
  if (settings === null && options.requireSettingsFile === true) return;
  if (
    settings !== null &&
    claudeHooksAreExactlyCurrent(
      parseClaudeSettingsHooks(settings.text),
      receipt,
    )
  )
    return;

  await serializeClientMutation(options.receiptPath, async () => {
    const lockedReceipt = await readHookConvergenceReceipt(options);
    if (lockedReceipt === null) return;
    const lockedSettings = await readTextFile(options.claudeSettingsPath, true);
    if (lockedSettings === null && options.requireSettingsFile === true) return;
    if (
      lockedSettings !== null &&
      claudeHooksAreExactlyCurrent(
        parseClaudeSettingsHooks(lockedSettings.text),
        lockedReceipt,
      )
    )
      return;
    await mergeClaudeHooks(
      options.claudeSettingsPath,
      lockedReceipt.installId,
      lockedReceipt.hookSpaceKey,
      lockedReceipt.runtimeCommand,
      lockedReceipt.runtimeScript,
      false,
      true,
      options.requireSettingsFile === true,
    );
  });
}

/**
 * Rebinds receipt-owned client commands during an explicit installation
 * update. The durable script path, installation identity, spaces, and client
 * ownership remain fixed; only the Node executable may change.
 *
 * The v3 receipt doubles as a crash-retry journal. Until every owned live
 * registration and hook has converged, it continues to name the old command.
 * A failed attempt restores mutations made by that attempt when possible, and
 * a later attempt safely accepts an exact old/new mixture left by process loss.
 */
export async function rebindClients(
  options: ClientRegistrationOptions,
): Promise<void> {
  await serializeClientMutation(options.receiptPath, () =>
    rebindClientsUnlocked(options),
  );
}

interface ClientRuntimeMutation {
  readonly client: "claude-code" | "codex";
  readonly serverName: string;
  readonly spaceKey: string;
  readonly original: "absent" | "old";
}

async function rebindClientsUnlocked(
  options: ClientRegistrationOptions,
): Promise<void> {
  assertInstallId(options.installId);
  assertSpaces(options.spaces);
  assertAbsoluteRuntime(options.runtimeCommand, options.runtimeScript);
  assertClaudeConfigPath(options);
  assertClaudeHookRuntime(options);
  if (!isAbsolute(options.receiptPath)) throw cliError("client-config-invalid");
  safeRuntimePath(options.receiptPath);
  const receiptFile = await readTextFile(options.receiptPath, true);
  // Update is not an ownership-adoption path. Without the receipt there is no
  // authoritative old command to migrate and no proof that matching live
  // registrations belong to this installation.
  if (receiptFile === null) throw cliError("client-config-conflict");
  if (receiptFile.mode !== 0o600) throw cliError("client-config-conflict");
  const prior = parseClientReceipt(receiptFile.text);
  if (
    prior.installId !== options.installId ||
    prior.runtimeScript !== options.runtimeScript
  )
    throw cliError("client-config-conflict");
  assertAbsoluteRuntime(prior.runtimeCommand, prior.runtimeScript);
  if (prior.runtimeCommand === options.runtimeCommand) {
    await registerClientsUnlocked(options);
    return;
  }
  if (prior.hookSpaceKey !== options.spaces[0]?.key)
    throw cliError("client-config-conflict");
  const codexNames = new Set(prior.codex);
  const claudeNames = new Set(prior.claude);
  assertReceiptNames(codexNames, options.installId, options.spaces);
  assertReceiptNames(claudeNames, options.installId, options.spaces);
  if (
    (!options.clients.includes("codex") && codexNames.size > 0) ||
    (!options.clients.includes("claude-code") && claudeNames.size > 0)
  )
    throw cliError("client-config-conflict");

  // Prove every receipt claim before the first mutation. Exact new-command
  // entries are accepted only as resumable progress from a lost prior update;
  // any third shape is foreign and blocks the entire rebind.
  for (const serverName of prior.codex) {
    const spaceKey = receiptSpaceKey(
      serverName,
      options.installId,
      options.spaces,
    );
    assertRebindableRegistration(
      await inspectCodexRegistration(options.runner, serverName),
      prior,
      options.runtimeCommand,
      spaceKey,
    );
  }
  for (const serverName of prior.claude) {
    const spaceKey = receiptSpaceKey(
      serverName,
      options.installId,
      options.spaces,
    );
    assertRebindableRegistration(
      await inspectClaudeRegistration(
        options.claudeMcpConfigPath as string,
        serverName,
      ),
      prior,
      options.runtimeCommand,
      spaceKey,
    );
  }

  // A canonical name not present in the receipt is not ours to replace, even
  // if it happens to point at structurally similar argv. Absence is safe: the
  // ordinary registration path journals ownership before adding it later.
  for (const space of options.spaces) {
    const serverName = clientServerName(options.installId, space.key);
    if (
      options.clients.includes("codex") &&
      !codexNames.has(serverName) &&
      (await inspectCodexRegistration(options.runner, serverName)) !== null
    )
      throw cliError("client-config-conflict");
    if (
      options.clients.includes("claude-code") &&
      !claudeNames.has(serverName) &&
      (await inspectClaudeRegistration(
        options.claudeMcpConfigPath as string,
        serverName,
      )) !== null
    )
      throw cliError("client-config-conflict");
  }

  const rebindClaudeHooks =
    prior.claude.length > 0 && options.claudeSettingsPath !== undefined;
  if (prior.claude.length > 0 && !rebindClaudeHooks)
    throw cliError("client-config-invalid");
  if (rebindClaudeHooks)
    await rewriteClaudeHookCommand(
      options.claudeSettingsPath as string,
      prior,
      options.runtimeCommand,
      false,
    );

  const mutations: ClientRuntimeMutation[] = [];
  let hooksChanged = false;
  try {
    for (const serverName of prior.codex) {
      const spaceKey = receiptSpaceKey(
        serverName,
        options.installId,
        options.spaces,
      );
      await migrateOwnedClientRegistration(
        options,
        prior,
        "codex",
        serverName,
        spaceKey,
        mutations,
      );
    }
    for (const serverName of prior.claude) {
      const spaceKey = receiptSpaceKey(
        serverName,
        options.installId,
        options.spaces,
      );
      await migrateOwnedClientRegistration(
        options,
        prior,
        "claude-code",
        serverName,
        spaceKey,
        mutations,
      );
    }
    if (rebindClaudeHooks) {
      await rewriteClaudeHookCommand(
        options.claudeSettingsPath as string,
        prior,
        options.runtimeCommand,
        true,
      );
      hooksChanged = true;
    }
    await writeClientReceipt(options.receiptPath, {
      ...prior,
      runtimeCommand: options.runtimeCommand,
    });
  } catch (error) {
    let rollbackFailed = false;
    if (hooksChanged) {
      try {
        await rewriteClaudeHookCommand(
          options.claudeSettingsPath as string,
          { ...prior, runtimeCommand: options.runtimeCommand },
          prior.runtimeCommand,
          true,
        );
      } catch {
        rollbackFailed = true;
      }
    }
    if (!(await rollbackClientRuntimeMutations(options, prior, mutations)))
      rollbackFailed = true;
    if (rollbackFailed) throw cliError("client-config-conflict");
    throw error;
  }

  // Finish normal repair work (missing registrations, legacy aliases,
  // instructions) only after the command migration receipt is committed.
  await registerClientsUnlocked(options);
}

function assertRebindableRegistration(
  registration: unknown | null,
  prior: ClientReceipt,
  nextCommand: string,
  spaceKey: string,
): "absent" | "new" | "old" {
  if (registration === null) return "absent";
  const args = [prior.runtimeScript, ...runtimeArgs(prior.installId, spaceKey)];
  if (sameStdioRegistration(registration, prior.runtimeCommand, args))
    return "old";
  if (sameStdioRegistration(registration, nextCommand, args)) return "new";
  throw cliError("client-config-conflict");
}

async function migrateOwnedClientRegistration(
  options: ClientRegistrationOptions,
  prior: ClientReceipt,
  client: "claude-code" | "codex",
  serverName: string,
  spaceKey: string,
  mutations: ClientRuntimeMutation[],
): Promise<void> {
  const existing = await inspectClientRegistration(options, client, serverName);
  const state = assertRebindableRegistration(
    existing,
    prior,
    options.runtimeCommand,
    spaceKey,
  );
  if (state === "new") return;
  mutations.push({ client, serverName, spaceKey, original: state });
  if (state === "old") {
    await removeClientRegistration(options, client, serverName);
    if ((await inspectClientRegistration(options, client, serverName)) !== null)
      throw cliError("client-config-conflict");
  }
  await addClientRegistration(
    options,
    client,
    serverName,
    options.runtimeCommand,
    prior.runtimeScript,
    spaceKey,
  );
  const installed = await inspectClientRegistration(
    options,
    client,
    serverName,
  );
  if (
    assertRebindableRegistration(
      installed,
      prior,
      options.runtimeCommand,
      spaceKey,
    ) !== "new"
  )
    throw cliError("client-config-conflict");
}

async function rollbackClientRuntimeMutations(
  options: ClientRegistrationOptions,
  prior: ClientReceipt,
  mutations: readonly ClientRuntimeMutation[],
): Promise<boolean> {
  let complete = true;
  for (const mutation of [...mutations].reverse()) {
    try {
      let state = assertRebindableRegistration(
        await inspectClientRegistration(
          options,
          mutation.client,
          mutation.serverName,
        ),
        prior,
        options.runtimeCommand,
        mutation.spaceKey,
      );
      if (state === "new") {
        await removeClientRegistration(
          options,
          mutation.client,
          mutation.serverName,
        );
        if (
          (await inspectClientRegistration(
            options,
            mutation.client,
            mutation.serverName,
          )) !== null
        )
          throw cliError("client-config-conflict");
        state = "absent";
      }
      if (mutation.original === "absent") {
        if (state !== "absent") throw cliError("client-config-conflict");
        continue;
      }
      if (state === "absent") {
        await addClientRegistration(
          options,
          mutation.client,
          mutation.serverName,
          prior.runtimeCommand,
          prior.runtimeScript,
          mutation.spaceKey,
        );
        state = assertRebindableRegistration(
          await inspectClientRegistration(
            options,
            mutation.client,
            mutation.serverName,
          ),
          prior,
          options.runtimeCommand,
          mutation.spaceKey,
        );
      }
      if (state !== "old") throw cliError("client-config-conflict");
    } catch {
      complete = false;
    }
  }
  return complete;
}

async function inspectClientRegistration(
  options: ClientRegistrationOptions,
  client: "claude-code" | "codex",
  serverName: string,
): Promise<unknown | null> {
  return client === "codex"
    ? await inspectCodexRegistration(options.runner, serverName)
    : await inspectClaudeRegistration(
        options.claudeMcpConfigPath as string,
        serverName,
      );
}

async function removeClientRegistration(
  options: ClientRegistrationOptions,
  client: "claude-code" | "codex",
  serverName: string,
): Promise<void> {
  await requireSuccess(
    options.runner.run(
      client === "codex"
        ? { command: "codex", args: ["mcp", "remove", serverName] }
        : {
            command: "claude",
            args: ["mcp", "remove", "--scope", "user", serverName],
          },
    ),
  );
}

async function addClientRegistration(
  options: ClientRegistrationOptions,
  client: "claude-code" | "codex",
  serverName: string,
  runtimeCommand: string,
  runtimeScript: string,
  spaceKey: string,
): Promise<void> {
  const commandArgs = [
    runtimeScript,
    ...runtimeArgs(options.installId, spaceKey),
  ];
  await requireSuccess(
    options.runner.run(
      client === "codex"
        ? {
            command: "codex",
            args: [
              "mcp",
              "add",
              serverName,
              "--",
              runtimeCommand,
              ...commandArgs,
            ],
          }
        : {
            command: "claude",
            args: [
              "mcp",
              "add",
              "--scope",
              "user",
              serverName,
              "--",
              runtimeCommand,
              ...commandArgs,
            ],
          },
    ),
  );
}

async function registerClientsUnlocked(
  options: ClientRegistrationOptions,
): Promise<void> {
  assertInstallId(options.installId);
  assertSpaces(options.spaces);
  assertAbsoluteRuntime(options.runtimeCommand, options.runtimeScript);
  assertClaudeConfigPath(options);
  assertClaudeHookRuntime(options);
  const prior = await readReceipt(options.receiptPath);
  if (
    prior !== null &&
    (prior.installId !== options.installId ||
      prior.runtimeCommand !== options.runtimeCommand ||
      prior.runtimeScript !== options.runtimeScript)
  )
    throw cliError("client-config-conflict");
  const baseReceipt: ClientReceipt = {
    format: "memory-cortex/client-registration",
    version: 3,
    installId: options.installId,
    codex: prior?.codex ?? [],
    claude: prior?.claude ?? [],
    hookSpaceKey: options.spaces[0]?.key ?? "",
    runtimeCommand: options.runtimeCommand,
    runtimeScript: options.runtimeScript,
  };
  // Persist ownership before the first external mutation. A failed or
  // uncertain lookup must leave enough evidence for a safe retry/uninstall.
  if (prior === null)
    await writeClientReceipt(options.receiptPath, baseReceipt);
  const codex = new Set(baseReceipt.codex);
  const claude = new Set(baseReceipt.claude);
  assertReceiptNames(codex, options.installId, options.spaces);
  assertReceiptNames(claude, options.installId, options.spaces);
  for (const space of options.spaces) {
    const serverName = clientServerName(options.installId, space.key);
    const commandArgs = [
      options.runtimeScript,
      ...runtimeArgs(options.installId, space.key),
    ];
    if (options.clients.includes("codex")) {
      const existing = await inspectCodexRegistration(
        options.runner,
        serverName,
      );
      if (existing !== null) {
        if (
          !sameStdioRegistration(existing, options.runtimeCommand, commandArgs)
        )
          throw cliError("client-config-conflict");
      } else {
        codex.add(serverName);
        await writeClientReceipt(options.receiptPath, {
          ...baseReceipt,
          codex: [...codex].sort(),
          claude: [...claude].sort(),
        });
        await requireSuccess(
          options.runner.run({
            command: "codex",
            args: [
              "mcp",
              "add",
              serverName,
              "--",
              options.runtimeCommand,
              ...commandArgs,
            ],
          }),
        );
        const installed = await inspectCodexRegistration(
          options.runner,
          serverName,
        );
        if (
          installed === null ||
          !sameStdioRegistration(installed, options.runtimeCommand, commandArgs)
        )
          throw cliError("client-config-conflict");
      }
      codex.add(serverName);
      await writeClientReceipt(options.receiptPath, {
        ...baseReceipt,
        codex: [...codex].sort(),
        claude: [...claude].sort(),
      });
    }
    if (options.clients.includes("claude-code")) {
      const claudePath = options.claudeMcpConfigPath as string;
      const existing = await inspectClaudeRegistration(claudePath, serverName);
      if (existing !== null) {
        if (
          !sameStdioRegistration(existing, options.runtimeCommand, commandArgs)
        )
          throw cliError("client-config-conflict");
      } else {
        claude.add(serverName);
        await writeClientReceipt(options.receiptPath, {
          ...baseReceipt,
          codex: [...codex].sort(),
          claude: [...claude].sort(),
        });
        await requireSuccess(
          options.runner.run({
            command: "claude",
            args: [
              "mcp",
              "add",
              "--scope",
              "user",
              serverName,
              "--",
              options.runtimeCommand,
              ...commandArgs,
            ],
          }),
        );
        const installed = await inspectClaudeRegistration(
          claudePath,
          serverName,
        );
        if (
          installed === null ||
          !sameStdioRegistration(installed, options.runtimeCommand, commandArgs)
        )
          throw cliError("client-config-conflict");
      }
      claude.add(serverName);
      await writeClientReceipt(options.receiptPath, {
        ...baseReceipt,
        codex: [...codex].sort(),
        claude: [...claude].sort(),
      });
    }
  }

  // Version-3 receipts produced before install-aware names can contain the
  // global `memory-cortex-space-N` aliases. Add every replacement first, then
  // retire only a legacy entry that still points at this exact installation.
  // If another installation won the old global alias, relinquish the stale
  // receipt claim without mutating that installation's registration.
  for (const space of options.spaces) {
    const legacyName = legacyServerNameFor(space.key);
    const commandArgs = [
      options.runtimeScript,
      ...runtimeArgs(options.installId, space.key),
    ];
    if (codex.has(legacyName)) {
      await retireLegacyCodexRegistration(options, legacyName, commandArgs);
      codex.delete(legacyName);
      await writeClientReceipt(options.receiptPath, {
        ...baseReceipt,
        codex: [...codex].sort(),
        claude: [...claude].sort(),
      });
    }
    if (claude.has(legacyName)) {
      await retireLegacyClaudeRegistration(options, legacyName, commandArgs);
      claude.delete(legacyName);
      await writeClientReceipt(options.receiptPath, {
        ...baseReceipt,
        codex: [...codex].sort(),
        claude: [...claude].sort(),
      });
    }
  }

  if (
    options.claudeSettingsPath !== undefined &&
    options.clients.includes("claude-code")
  ) {
    // Claude's hook registry is GLOBAL, so the moment a SECOND Claude-enabled
    // install owns hook entries every session fires both and is persisted into
    // both ledgers. Latch enforcement BEFORE those entries exist: after this
    // point a missing or invalid routing policy denies instead of broadcasting.
    if (await hasOtherValidClaudeInstallation(options))
      await requireClaudeHookRouting(dirname(options.receiptPath));
    await mergeClaudeHooks(
      options.claudeSettingsPath,
      options.installId,
      options.spaces[0]?.key ?? "",
      options.runtimeCommand,
      options.runtimeScript,
      false,
      prior !== null && receiptCorroboratesClaudeHooks(prior),
      false,
    );
  }
  if (
    options.instructionPath !== undefined &&
    options.clients.includes("claude-code")
  ) {
    await mergeInstructionBlock(options.instructionPath, false);
  }
  await writeJsonAtomic(
    options.receiptPath,
    {
      ...baseReceipt,
      codex: [...codex].sort(),
      claude: [...claude].sort(),
    } satisfies ClientReceipt,
    0o600,
  );
}

export async function unregisterClients(
  options: ClientRegistrationOptions,
): Promise<void> {
  await serializeClientMutation(options.receiptPath, () =>
    unregisterClientsUnlocked(options),
  );
}

async function unregisterClientsUnlocked(
  options: ClientRegistrationOptions,
): Promise<void> {
  assertInstallId(options.installId);
  assertSpaces(options.spaces);
  assertAbsoluteRuntime(options.runtimeCommand, options.runtimeScript);
  assertClaudeConfigPath(options);
  assertClaudeHookRuntime(options);
  const prior = await readReceipt(options.receiptPath);
  if (prior === null) return;
  if (
    prior.installId !== options.installId ||
    prior.runtimeCommand !== options.runtimeCommand ||
    prior.runtimeScript !== options.runtimeScript
  )
    throw cliError("client-config-conflict");
  let remainingCodex = [...prior.codex];
  let remainingClaude = [...prior.claude];
  for (const serverName of prior.codex) {
    const spaceKey = receiptSpaceKey(
      serverName,
      options.installId,
      options.spaces,
    );
    const args = [
      prior.runtimeScript,
      ...runtimeArgs(options.installId, spaceKey),
    ];
    const existing = await inspectCodexRegistration(options.runner, serverName);
    if (
      existing !== null &&
      !sameStdioRegistration(existing, prior.runtimeCommand, args)
    )
      throw cliError("client-config-conflict");
    if (existing !== null)
      await requireSuccess(
        options.runner.run({
          command: "codex",
          args: ["mcp", "remove", serverName],
        }),
      );
    if (
      existing !== null &&
      (await inspectCodexRegistration(options.runner, serverName)) !== null
    )
      throw cliError("client-config-conflict");
    remainingCodex = remainingCodex.filter((name) => name !== serverName);
    await writeClientReceipt(options.receiptPath, {
      ...prior,
      codex: remainingCodex,
      claude: remainingClaude,
    });
  }
  for (const serverName of prior.claude) {
    const spaceKey = receiptSpaceKey(
      serverName,
      options.installId,
      options.spaces,
    );
    const args = [
      prior.runtimeScript,
      ...runtimeArgs(options.installId, spaceKey),
    ];
    const existing = await inspectClaudeRegistration(
      options.claudeMcpConfigPath as string,
      serverName,
    );
    if (
      existing !== null &&
      !sameStdioRegistration(existing, prior.runtimeCommand, args)
    )
      throw cliError("client-config-conflict");
    if (existing !== null)
      await requireSuccess(
        options.runner.run({
          command: "claude",
          args: ["mcp", "remove", "--scope", "user", serverName],
        }),
      );
    if (
      existing !== null &&
      (await inspectClaudeRegistration(
        options.claudeMcpConfigPath as string,
        serverName,
      )) !== null
    )
      throw cliError("client-config-conflict");
    remainingClaude = remainingClaude.filter((name) => name !== serverName);
    await writeClientReceipt(options.receiptPath, {
      ...prior,
      codex: remainingCodex,
      claude: remainingClaude,
    });
  }
  if (options.claudeSettingsPath !== undefined)
    await mergeClaudeHooks(
      options.claudeSettingsPath,
      options.installId,
      prior.hookSpaceKey,
      prior.runtimeCommand,
      prior.runtimeScript,
      true,
      receiptCorroboratesClaudeHooks(prior),
      false,
    );
  if (options.instructionPath !== undefined && prior.claude.length > 0)
    await mergeInstructionBlock(
      options.instructionPath,
      !(await hasOtherValidClaudeInstallation(options)),
    );
  await rm(options.receiptPath, { force: true });
}

/**
 * The instruction block is shared by every Claude-enabled installation in one
 * state directory. Only a canonical, owner-private receipt whose live Claude
 * registrations still point at its exact runtime counts as another owner.
 * Malformed, stale, symlinked, or foreign receipts never keep global config
 * alive.
 */
async function hasOtherValidClaudeInstallation(
  options: ClientRegistrationOptions,
): Promise<boolean> {
  const directory = dirname(options.receiptPath);
  const ownName = basename(options.receiptPath);
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    throw cliError("client-config-invalid");
  }
  for (const entry of entries.sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    if (!entry.isFile() || entry.name === ownName) continue;
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})\.clients\.json$/.exec(
      entry.name,
    );
    if (match === null) continue;
    let receipt: ClientReceipt | null;
    try {
      const file = await readTextFile(join(directory, entry.name), true);
      receipt =
        file === null || file.mode !== 0o600
          ? null
          : parseClientReceipt(file.text);
    } catch {
      continue;
    }
    if (
      receipt === null ||
      receipt.installId !== match[1] ||
      receipt.installId === options.installId ||
      receipt.claude.length === 0 ||
      !validReceiptRuntime(receipt) ||
      !(await hasExactLiveClaudeRegistrations(options, receipt)) ||
      !(await hasExactLiveClaudeHooks(options.claudeSettingsPath, receipt))
    )
      continue;
    return true;
  }
  return false;
}

/**
 * Positively prove that `installId` is the ONLY installation holding live
 * Claude hook registrations.
 *
 * This is the sole justification for legacy unrouted behavior, so it is a
 * proof, not a guess: it enumerates every `<stateDirectory>/*.clients.json`,
 * counts the receipts whose Claude hook entries are actually present and
 * exactly owned in the live settings file, and demands the count be one and
 * that one be us. A malformed receipt, an unreadable directory, a foreign-mode
 * file, a name/id mismatch, or any thrown error is AMBIGUITY, and ambiguity
 * returns false — which the caller turns into a denial. Nothing here is allowed
 * to fail open.
 */
export async function provesSoleClaudeHookInstallation(options: {
  readonly stateDirectory: string;
  readonly installId: string;
  readonly claudeSettingsPath: string;
}): Promise<boolean> {
  try {
    assertInstallId(options.installId);
    if (
      !isAbsolute(options.stateDirectory) ||
      !isAbsolute(options.claudeSettingsPath)
    )
      return false;
    safeRuntimePath(options.stateDirectory);
    safeRuntimePath(options.claudeSettingsPath);
    const entries = await readdir(options.stateDirectory, {
      withFileTypes: true,
    });
    const owners: string[] = [];
    const receipts: ClientReceipt[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})\.clients\.json$/.exec(
        entry.name,
      );
      if (match === null) continue;
      const file = await readTextFile(
        join(options.stateDirectory, entry.name),
        true,
      );
      // A receipt we cannot read or trust is ambiguity, never an absence.
      if (file === null || file.mode !== 0o600) return false;
      const receipt = parseClientReceipt(file.text);
      if (receipt.installId !== match[1] || !validReceiptRuntime(receipt))
        return false;
      receipts.push(receipt);
      if (receipt.claude.length === 0) continue;
      if (await hasExactLiveClaudeHooks(options.claudeSettingsPath, receipt))
        owners.push(receipt.installId);
    }
    return (
      owners.length === 1 &&
      owners[0] === options.installId &&
      !(await hasAmbiguousClaudeHookClaims(
        options.claudeSettingsPath,
        receipts,
      ))
    );
  } catch {
    return false;
  }
}

function validReceiptRuntime(receipt: ClientReceipt): boolean {
  try {
    assertInstallId(receipt.installId);
    assertAbsoluteRuntime(receipt.runtimeCommand, receipt.runtimeScript);
    return true;
  } catch {
    return false;
  }
}

async function hasExactLiveClaudeRegistrations(
  options: ClientRegistrationOptions,
  receipt: ClientReceipt,
): Promise<boolean> {
  const path = options.claudeMcpConfigPath;
  if (path === undefined) return false;
  for (const serverName of receipt.claude) {
    const prefix = `${SERVER_PREFIX}-${receipt.installId}-`;
    if (!serverName.startsWith(prefix)) return false;
    const spaceKey = serverName.slice(prefix.length);
    if (!/^space-[1-9][0-9]*$/.test(spaceKey)) return false;
    let expectedName: string;
    try {
      expectedName = clientServerName(receipt.installId, spaceKey);
    } catch {
      return false;
    }
    if (serverName !== expectedName) return false;
    let registration: unknown | null;
    try {
      registration = await inspectClaudeRegistration(path, serverName);
    } catch {
      return false;
    }
    if (
      registration === null ||
      !sameStdioRegistration(registration, receipt.runtimeCommand, [
        receipt.runtimeScript,
        ...runtimeArgs(receipt.installId, spaceKey),
      ])
    )
      return false;
  }
  return true;
}

async function hasExactLiveClaudeHooks(
  path: string | undefined,
  receipt: ClientReceipt,
): Promise<boolean> {
  if (
    path === undefined ||
    !receipt.claude.includes(
      clientServerName(receipt.installId, receipt.hookSpaceKey),
    )
  )
    return false;
  const file = await readTextFile(path, true).catch(() => null);
  if (file === null) return false;
  try {
    const hooks = parseClaudeSettingsHooks(file.text);
    return HOOK_EVENTS.every((event) => {
      const entries = hooks[event];
      if (!Array.isArray(entries)) return false;
      return entries.some((entry) => {
        const state = recognizeHookEntry(
          entry,
          hookExpectation(receipt, event),
        );
        return (
          state === "exact-current" ||
          state === "current-stale" ||
          state === "exact-legacy-owned"
        );
      });
    });
  } catch {
    return false;
  }
}

async function hasAmbiguousClaudeHookClaims(
  path: string,
  receipts: readonly ClientReceipt[],
): Promise<boolean> {
  const file = await readTextFile(path, true);
  if (file === null) return true;
  const hooks = parseClaudeSettingsHooks(file.text);
  for (const event of HOOK_EVENTS) {
    const entries = hooks[event];
    if (!Array.isArray(entries)) return true;
    for (const entry of entries) {
      let attributed = false;
      for (const receipt of receipts) {
        const state = recognizeHookEntry(
          entry,
          hookExpectation(receipt, event),
        );
        if (state === "canonical-zombie" || state === "foreign-claim")
          return true;
        if (
          state === "exact-current" ||
          state === "current-stale" ||
          state === "exact-legacy-owned"
        ) {
          if (!receiptCorroboratesClaudeHooks(receipt)) return true;
          attributed = true;
        }
      }
      if (!attributed && claimsAnyInstallHookEntry(entry)) return true;
    }
  }
  return false;
}

function parseClaudeSettingsHooks(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw cliError("client-config-invalid");
  }
  if (!record(value)) throw cliError("client-config-invalid");
  const hooks = value["hooks"];
  if (hooks === undefined) return {};
  if (!record(hooks)) throw cliError("client-config-invalid");
  return hooks;
}

function claudeHooksAreExactlyCurrent(
  hooks: Record<string, unknown>,
  owner: Pick<
    ClientReceipt,
    "hookSpaceKey" | "installId" | "runtimeCommand" | "runtimeScript"
  >,
): boolean {
  return HOOK_EVENTS.every((event) => {
    const entries = hooks[event];
    if (!Array.isArray(entries)) return false;
    const expectation = hookExpectation(owner, event);
    const states = entries.map((entry) =>
      recognizeHookEntry(entry, expectation),
    );
    return (
      states.filter((state) => state === "exact-current").length === 1 &&
      states.every((state) => state === "exact-current" || state === "absent")
    );
  });
}

async function rewriteClaudeHookCommand(
  path: string,
  source: ClientReceipt,
  targetCommand: string,
  write: boolean,
): Promise<void> {
  if (!isAbsolute(path)) throw cliError("client-config-invalid");
  safeRuntimePath(path);
  let existing = await readTextFile(path, true);
  for (
    let attempt = 0;
    attempt < CLAUDE_SETTINGS_MERGE_ATTEMPT_COUNT;
    attempt += 1
  ) {
    let settings: Record<string, unknown>;
    try {
      settings =
        existing === null
          ? {}
          : (JSON.parse(existing.text) as Record<string, unknown>);
    } catch {
      throw cliError("client-config-invalid");
    }
    if (!record(settings)) throw cliError("client-config-invalid");
    const hooks = settings["hooks"] === undefined ? {} : settings["hooks"];
    if (!record(hooks)) throw cliError("client-config-invalid");
    const nextHooks: Record<string, unknown> = { ...hooks };
    for (const event of HOOK_EVENTS) {
      const sourceExpectation = hookExpectation(source, event);
      const targetExpectation = hookExpectation(
        { ...source, runtimeCommand: targetCommand },
        event,
      );
      const current = nextHooks[event] === undefined ? [] : nextHooks[event];
      if (!Array.isArray(current)) throw cliError("client-config-invalid");
      const states = current.map((entry) =>
        recognizeRebindHookEntry(entry, sourceExpectation, targetExpectation),
      );
      if (
        states.some(
          (state) =>
            state === "foreign-claim" ||
            (state === "canonical-zombie" &&
              !receiptCorroboratesClaudeHooks(source)),
        )
      )
        throw cliError("client-config-conflict");
      nextHooks[event] = [
        ...current.filter((_entry, index) => states[index] === "absent"),
        { hooks: [targetExpectation.current] },
      ];
    }
    if (!write) return;
    const fresh = await readTextFile(path, true);
    if (!sameTextFileSnapshot(existing, fresh)) {
      if (attempt === CLAUDE_SETTINGS_MERGE_ATTEMPT_COUNT - 1)
        throw cliError("client-config-conflict");
      existing = fresh;
      continue;
    }
    await writeJsonAtomic(
      path,
      { ...settings, hooks: nextHooks },
      existing?.mode ?? 0o600,
    );
    return;
  }
}

async function mergeClaudeHooks(
  path: string,
  installId: string,
  spaceKey: string,
  runtimeCommand: string,
  runtimeScript: string,
  remove: boolean,
  zombieCorroborated: boolean,
  requireExisting: boolean,
): Promise<void> {
  assertAbsoluteConfigPath(path);
  let existing = await readTextFile(path, true);
  for (
    let attempt = 0;
    attempt < CLAUDE_SETTINGS_MERGE_ATTEMPT_COUNT;
    attempt += 1
  ) {
    if (existing === null && requireExisting) return;
    let settings: Record<string, unknown>;
    try {
      settings =
        existing === null
          ? {}
          : (JSON.parse(existing.text) as Record<string, unknown>);
    } catch {
      throw cliError("client-config-invalid");
    }
    if (!record(settings)) throw cliError("client-config-invalid");
    const hooks = settings["hooks"] === undefined ? {} : settings["hooks"];
    if (!record(hooks)) throw cliError("client-config-invalid");
    const nextHooks: Record<string, unknown> = { ...hooks };
    for (const event of HOOK_EVENTS) {
      const expectation = hookExpectation(
        {
          installId,
          hookSpaceKey: spaceKey,
          runtimeCommand,
          runtimeScript,
        },
        event,
      );
      const current = nextHooks[event] === undefined ? [] : nextHooks[event];
      if (!Array.isArray(current)) throw cliError("client-config-invalid");
      const states = current.map((entry) =>
        recognizeHookEntry(entry, expectation),
      );
      if (
        states.some(
          (state) =>
            state === "foreign-claim" ||
            (state === "canonical-zombie" && !zombieCorroborated),
        )
      )
        throw cliError("client-config-conflict");
      const filtered = current.filter(
        (_entry, index) => states[index] === "absent",
      );
      if (!remove) filtered.push({ hooks: [expectation.current] });
      if (filtered.length === 0) Reflect.deleteProperty(nextHooks, event);
      else nextHooks[event] = filtered;
    }
    const next = { ...settings };
    if (Object.keys(nextHooks).length === 0) delete next["hooks"];
    else next["hooks"] = nextHooks;
    const fresh = await readTextFile(path, true);
    if (fresh === null && requireExisting) return;
    if (!sameTextFileSnapshot(existing, fresh)) {
      if (attempt === CLAUDE_SETTINGS_MERGE_ATTEMPT_COUNT - 1)
        throw cliError("client-config-conflict");
      existing = fresh;
      continue;
    }
    await writeJsonAtomic(path, next, existing?.mode ?? 0o600);
    return;
  }
}

async function mergeInstructionBlock(
  path: string,
  remove: boolean,
): Promise<void> {
  const existing = await readTextFile(path, true);
  const text = existing?.text ?? "";
  const start = text.indexOf(MEMORY_CORTEX_INSTRUCTION_MARKERS.start);
  const end = text.indexOf(MEMORY_CORTEX_INSTRUCTION_MARKERS.end);
  if (start >= 0 !== end >= 0 || (start >= 0 && end < start))
    throw cliError("client-config-conflict");
  let without = text;
  if (start >= 0 && end >= start) {
    without =
      `${text.slice(0, start)}${text.slice(end + MEMORY_CORTEX_INSTRUCTION_MARKERS.end.length)}`
        .replace(/\n{3,}/g, "\n\n")
        .trim();
  }
  const next = remove
    ? without
    : [without, memoryCortexInstructionBlock()]
        .filter((item) => item.length > 0)
        .join("\n\n");
  await writeTextAtomic(
    path,
    next.length === 0 ? "" : `${next}\n`,
    existing?.mode ?? 0o644,
  );
}

interface HookHandler {
  readonly type: "command";
  readonly command: string;
  readonly timeout: number;
}

type HookEntryState =
  | "exact-current"
  | "current-stale"
  | "exact-legacy-owned"
  | "canonical-zombie"
  | "foreign-claim"
  | "absent";

interface HookExpectation {
  readonly installId: string;
  readonly spaceKey: string;
  readonly event: (typeof HOOK_EVENTS)[number];
  readonly runtimeCommand: string;
  readonly runtimeScript: string;
  readonly current: HookHandler;
}

function hookExpectation(
  owner: Pick<
    ClientReceipt,
    "hookSpaceKey" | "installId" | "runtimeCommand" | "runtimeScript"
  >,
  event: (typeof HOOK_EVENTS)[number],
): HookExpectation {
  return {
    installId: owner.installId,
    spaceKey: owner.hookSpaceKey,
    event,
    runtimeCommand: owner.runtimeCommand,
    runtimeScript: owner.runtimeScript,
    current: hookHandler(
      owner.installId,
      owner.hookSpaceKey,
      event,
      owner.runtimeCommand,
      owner.runtimeScript,
    ),
  };
}

function isOwnedHookEntry(value: unknown, expected: HookHandler): boolean {
  if (
    !record(value) ||
    !Array.isArray(value["hooks"]) ||
    value["hooks"].length !== 1 ||
    Object.keys(value).join(",") !== "hooks"
  )
    return false;
  const hook = value["hooks"][0];
  return (
    record(hook) &&
    hook["type"] === expected.type &&
    hook["command"] === expected.command &&
    hook["timeout"] === expected.timeout &&
    Object.keys(hook).sort().join(",") === "command,timeout,type"
  );
}

function isCurrentStaleHookEntry(
  value: unknown,
  expected: HookHandler,
): boolean {
  if (
    isOwnedHookEntry(value, expected) ||
    !record(value) ||
    !Array.isArray(value["hooks"]) ||
    value["hooks"].length !== 1 ||
    Object.keys(value).join(",") !== "hooks"
  )
    return false;
  const hook = value["hooks"][0];
  if (!record(hook)) return false;
  const keys = Object.keys(hook).sort();
  return (
    keys.length >= 2 &&
    keys.length <= 3 &&
    keys.includes("type") &&
    keys.includes("command") &&
    keys.every(
      (key) => key === "type" || key === "command" || key === "timeout",
    ) &&
    hook["type"] === "command" &&
    hook["command"] === expected.command
  );
}

function isExactLegacyOwnedHookEntry(
  value: unknown,
  expected: HookExpectation,
): boolean {
  if (
    !record(value) ||
    !Array.isArray(value["hooks"]) ||
    value["hooks"].length !== 1 ||
    Object.keys(value).join(",") !== "hooks"
  )
    return false;
  const hook = value["hooks"][0];
  if (!record(hook)) return false;
  const expectedKeys =
    expected.event === "SessionEnd"
      ? "args,async,command,timeout,type"
      : "args,command,timeout,type";
  const args = [
    expected.runtimeScript,
    "hook",
    "--install-id",
    expected.installId,
    "--space",
    expected.spaceKey,
  ];
  return (
    Object.keys(hook).sort().join(",") === expectedKeys &&
    hook["type"] === "command" &&
    hook["command"] === expected.runtimeCommand &&
    hook["timeout"] === (expected.event === "SessionEnd" ? 1 : 5) &&
    hook["async"] === (expected.event === "SessionEnd" ? true : undefined) &&
    Array.isArray(hook["args"]) &&
    hook["args"].length === args.length &&
    hook["args"].every((item, index) => item === args[index])
  );
}

function isCanonicalZombieHook(
  value: unknown,
  runtimeCommand: string,
): boolean {
  if (
    !record(value) ||
    !Array.isArray(value["hooks"]) ||
    value["hooks"].length !== 1 ||
    Object.keys(value).join(",") !== "hooks"
  )
    return false;
  const hook = value["hooks"][0];
  if (!record(hook)) return false;
  const keys = Object.keys(hook).sort();
  return (
    keys.length >= 2 &&
    keys.length <= 3 &&
    keys.includes("type") &&
    keys.includes("command") &&
    keys.every(
      (key) => key === "type" || key === "command" || key === "timeout",
    ) &&
    hook["type"] === "command" &&
    hook["command"] === runtimeCommand
  );
}

function recognizeHookEntry(
  value: unknown,
  expected: HookExpectation,
): HookEntryState {
  if (isOwnedHookEntry(value, expected.current)) return "exact-current";
  if (isCurrentStaleHookEntry(value, expected.current)) return "current-stale";
  if (isExactLegacyOwnedHookEntry(value, expected)) return "exact-legacy-owned";
  if (isCanonicalZombieHook(value, expected.runtimeCommand))
    return "canonical-zombie";
  if (
    claimsHookEntry(
      value,
      expected.runtimeCommand,
      expected.runtimeScript,
      expected.installId,
    ) ||
    claimsInstallHookEntry(value, expected.installId) ||
    claimsCurrentInstallHookEntry(value, expected.installId) ||
    claimsCurrentHookEntry(value, expected)
  )
    return "foreign-claim";
  return "absent";
}

function recognizeRebindHookEntry(
  value: unknown,
  source: HookExpectation,
  target: HookExpectation,
): HookEntryState {
  const states = [
    recognizeHookEntry(value, source),
    recognizeHookEntry(value, target),
  ];
  for (const state of [
    "exact-current",
    "current-stale",
    "exact-legacy-owned",
    "canonical-zombie",
    "foreign-claim",
  ] as const) {
    if (states.includes(state)) return state;
  }
  return "absent";
}

function claimsCurrentInstallHookEntry(
  value: unknown,
  installId: string,
): boolean {
  if (!record(value) || !Array.isArray(value["hooks"])) return false;
  return value["hooks"].some(
    (hook) =>
      record(hook) &&
      typeof hook["command"] === "string" &&
      currentHookCommandInstallIds(hook["command"]).includes(installId),
  );
}

function claimsHookEntry(
  value: unknown,
  runtimeCommand: string,
  runtimeScript: string,
  installId: string,
): boolean {
  if (!record(value) || !Array.isArray(value["hooks"])) return false;
  return value["hooks"].some(
    (hook) =>
      record(hook) &&
      hook["command"] === runtimeCommand &&
      Array.isArray(hook["args"]) &&
      hook["args"].includes(runtimeScript) &&
      hook["args"].includes(installId),
  );
}

function claimsInstallHookEntry(value: unknown, installId: string): boolean {
  if (!record(value) || !Array.isArray(value["hooks"])) return false;
  return value["hooks"].some(
    (hook) =>
      record(hook) &&
      typeof hook["command"] === "string" &&
      Array.isArray(hook["args"]) &&
      hook["args"].length === 6 &&
      typeof hook["args"][0] === "string" &&
      hook["args"][1] === "hook" &&
      hook["args"][2] === "--install-id" &&
      hook["args"][3] === installId &&
      hook["args"][4] === "--space" &&
      typeof hook["args"][5] === "string",
  );
}

function claimsCurrentHookEntry(
  value: unknown,
  expected: HookExpectation,
): boolean {
  if (!record(value) || !Array.isArray(value["hooks"])) return false;
  const prefix = `${quoteHookPath(expected.runtimeCommand)} ${quoteHookPath(expected.runtimeScript)} hook `;
  const installArgument = `--install-id ${expected.installId}`;
  return value["hooks"].some((hook) => {
    if (!record(hook) || typeof hook["command"] !== "string") return false;
    const command = hook["command"];
    return (
      command === expected.current.command ||
      (command.startsWith(prefix) &&
        ` ${command} `.includes(` ${installArgument} `))
    );
  });
}

function claimsAnyInstallHookEntry(value: unknown): boolean {
  if (!record(value) || !Array.isArray(value["hooks"])) return false;
  return value["hooks"].some((hook) => {
    if (!record(hook)) return false;
    if (Array.isArray(hook["args"])) {
      const args = hook["args"];
      const installIndex = args.indexOf("--install-id");
      return (
        args.includes("hook") &&
        installIndex >= 0 &&
        typeof args[installIndex + 1] === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(args[installIndex + 1])
      );
    }
    if (typeof hook["command"] !== "string") return false;
    return currentHookCommandInstallIds(hook["command"]).length > 0;
  });
}

function currentHookCommandInstallIds(command: string): readonly string[] {
  const parsed = /^"[^"\\\r\n]*" "[^"\\\r\n]*" hook(?: (.*))?$/.exec(command);
  if (parsed === null) return [];
  const argumentSuffix = parsed[1] ?? "";
  return [
    ...argumentSuffix.matchAll(
      /(?:^| )--install-id ([A-Za-z0-9][A-Za-z0-9._-]{0,127})(?= |$)/g,
    ),
  ].map((match) => match[1] as string);
}

function hookHandler(
  installId: string,
  spaceKey: string,
  event: (typeof HOOK_EVENTS)[number],
  runtimeCommand: string,
  runtimeScript: string,
): HookHandler {
  void event;
  return {
    type: "command",
    command: `${quoteHookPath(runtimeCommand)} ${quoteHookPath(runtimeScript)} hook --install-id ${installId} --space ${spaceKey}`,
    timeout: 5,
  };
}

function quoteHookPath(value: string): string {
  if (
    /["\\`$]/.test(value) ||
    [...value].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  )
    throw cliError("client-config-invalid");
  return `"${value}"`;
}

function runtimeArgs(installId: string, spaceKey: string): readonly string[] {
  return ["mcp-proxy", "--install-id", installId, "--space", spaceKey];
}

export function clientServerName(installId: string, spaceKey: string): string {
  assertInstallId(installId);
  if (!/^space-[1-9][0-9]*$/.test(spaceKey))
    throw cliError("client-config-invalid");
  const name = `${SERVER_PREFIX}-${installId}-${spaceKey}`;
  if (!safeClientName(name)) throw cliError("client-config-invalid");
  return name;
}

function legacyServerNameFor(spaceKey: string): string {
  return `${SERVER_PREFIX}-${spaceKey}`;
}

function assertReceiptNames(
  names: ReadonlySet<string>,
  installId: string,
  spaces: readonly { readonly key: string }[],
): void {
  const allowed = new Set(
    spaces.flatMap(({ key }) => [
      clientServerName(installId, key),
      legacyServerNameFor(key),
    ]),
  );
  if ([...names].some((name) => !allowed.has(name)))
    throw cliError("client-config-conflict");
}

function receiptSpaceKey(
  serverName: string,
  installId: string,
  spaces: readonly { readonly key: string }[],
): string {
  const matches = spaces.filter(
    ({ key }) =>
      serverName === clientServerName(installId, key) ||
      serverName === legacyServerNameFor(key),
  );
  if (matches.length !== 1) throw cliError("client-config-conflict");
  return matches[0]?.key as string;
}

async function retireLegacyCodexRegistration(
  options: ClientRegistrationOptions,
  serverName: string,
  commandArgs: readonly string[],
): Promise<void> {
  const existing = await inspectCodexRegistration(options.runner, serverName);
  if (existing === null) return;
  if (!sameStdioRegistration(existing, options.runtimeCommand, commandArgs))
    return;
  await requireSuccess(
    options.runner.run({
      command: "codex",
      args: ["mcp", "remove", serverName],
    }),
  );
  if ((await inspectCodexRegistration(options.runner, serverName)) !== null)
    throw cliError("client-config-conflict");
}

async function retireLegacyClaudeRegistration(
  options: ClientRegistrationOptions,
  serverName: string,
  commandArgs: readonly string[],
): Promise<void> {
  const path = options.claudeMcpConfigPath;
  if (path === undefined) throw cliError("client-config-invalid");
  const existing = await inspectClaudeRegistration(path, serverName);
  if (existing === null) return;
  if (!sameStdioRegistration(existing, options.runtimeCommand, commandArgs))
    return;
  await requireSuccess(
    options.runner.run({
      command: "claude",
      args: ["mcp", "remove", "--scope", "user", serverName],
    }),
  );
  if ((await inspectClaudeRegistration(path, serverName)) !== null)
    throw cliError("client-config-conflict");
}

interface ClientRegistrationHealthOptions {
  readonly installId: string;
  readonly spaces: readonly { readonly key: string }[];
  readonly clients: readonly ("claude-code" | "codex" | "generic-mcp")[];
  readonly runner: ChildProcessRunner;
  readonly runtimeCommand: string;
  readonly runtimeScript: string;
  readonly receiptPath: string;
  readonly claudeMcpConfigPath?: string | undefined;
  readonly claudeSettingsPath?: string | undefined;
  readonly instructionPath?: string | undefined;
}

export async function verifyClientRegistrations(
  options: ClientRegistrationHealthOptions,
): Promise<boolean> {
  try {
    assertInstallId(options.installId);
    assertAbsoluteRuntime(options.runtimeCommand, options.runtimeScript);
    assertClaudeConfigPath(options);
    if (!isAbsolute(options.receiptPath)) return false;
    safeRuntimePath(options.receiptPath);
    const receipt = await readReceipt(options.receiptPath);
    const expectedNames = options.spaces.map(({ key }) =>
      clientServerName(options.installId, key),
    );
    if (
      receipt === null ||
      receipt.installId !== options.installId ||
      receipt.runtimeCommand !== options.runtimeCommand ||
      receipt.runtimeScript !== options.runtimeScript ||
      receipt.hookSpaceKey !== options.spaces[0]?.key ||
      !sameNames(
        receipt.codex,
        options.clients.includes("codex") ? expectedNames : [],
      ) ||
      !sameNames(
        receipt.claude,
        options.clients.includes("claude-code") ? expectedNames : [],
      )
    )
      return false;
    for (const space of options.spaces) {
      if (!/^space-[1-9][0-9]*$/.test(space.key)) return false;
      const serverName = clientServerName(options.installId, space.key);
      const args = [
        options.runtimeScript,
        ...runtimeArgs(options.installId, space.key),
      ];
      if (options.clients.includes("codex")) {
        const registration = await inspectCodexRegistration(
          options.runner,
          serverName,
        );
        if (
          registration === null ||
          !sameStdioRegistration(registration, options.runtimeCommand, args)
        )
          return false;
      }
      if (options.clients.includes("claude-code")) {
        const registration = await inspectClaudeRegistration(
          options.claudeMcpConfigPath as string,
          serverName,
        );
        if (
          registration === null ||
          !sameStdioRegistration(registration, options.runtimeCommand, args)
        )
          return false;
      }
    }
    if (options.clients.includes("claude-code")) {
      if (
        options.claudeSettingsPath === undefined ||
        options.instructionPath === undefined ||
        !isAbsolute(options.claudeSettingsPath) ||
        !isAbsolute(options.instructionPath) ||
        !(await verifyClaudeHooks(options)) ||
        !(await verifyInstructionBlock(options.instructionPath))
      )
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function verifyClaudeHooks(
  options: ClientRegistrationHealthOptions,
): Promise<boolean> {
  const file = await readTextFile(options.claudeSettingsPath as string, true);
  if (file === null) return false;
  const hookSpaceKey = options.spaces[0]?.key;
  if (hookSpaceKey === undefined) return false;
  try {
    return claudeHooksAreExactlyCurrent(parseClaudeSettingsHooks(file.text), {
      installId: options.installId,
      hookSpaceKey,
      runtimeCommand: options.runtimeCommand,
      runtimeScript: options.runtimeScript,
    });
  } catch {
    return false;
  }
}

async function verifyInstructionBlock(path: string): Promise<boolean> {
  const file = await readTextFile(path, true);
  if (file === null) return false;
  const expected = memoryCortexInstructionBlock();
  const start = MEMORY_CORTEX_INSTRUCTION_MARKERS.start;
  const end = MEMORY_CORTEX_INSTRUCTION_MARKERS.end;
  const startIndex = file.text.indexOf(start);
  const endIndex = file.text.indexOf(end);
  return (
    startIndex >= 0 &&
    endIndex >= startIndex &&
    file.text.slice(startIndex, endIndex + end.length) === expected &&
    occurrences(file.text, start) === 1 &&
    occurrences(file.text, end) === 1
  );
}

function occurrences(value: string, needle: string): number {
  let count = 0;
  let offset = 0;
  while (offset <= value.length - needle.length) {
    const found = value.indexOf(needle, offset);
    if (found < 0) break;
    count += 1;
    offset = found + needle.length;
  }
  return count;
}

function sameNames(
  actual: readonly string[],
  expected: readonly string[],
): boolean {
  const sortedActual = [...actual].sort();
  const sortedExpected = [...expected].sort();
  return (
    sortedActual.length === sortedExpected.length &&
    sortedActual.every((name, index) => name === sortedExpected[index])
  );
}

async function inspectCodexRegistration(
  runner: ChildProcessRunner,
  serverName: string,
): Promise<unknown | null> {
  const result = await runner.run({
    command: "codex",
    args: ["mcp", "list", "--json"],
  });
  if (
    result.exitCode !== 0 ||
    result.stdoutTruncated === true ||
    result.stderrTruncated === true ||
    result.stdout.byteLength > MAX_FILE_BYTES
  ) {
    result.stdout.fill(0);
    result.stderr?.fill(0);
    throw cliError("client-config-invalid");
  }
  let value: unknown;
  try {
    const text = new TextDecoder("utf8", { fatal: true }).decode(result.stdout);
    result.stdout.fill(0);
    result.stderr?.fill(0);
    value = JSON.parse(text) as unknown;
  } catch {
    result.stdout.fill(0);
    result.stderr?.fill(0);
    throw cliError("client-config-invalid");
  }
  if (
    !Array.isArray(value) ||
    value.length > 1_024 ||
    value.some(
      (entry) =>
        !record(entry) ||
        typeof entry["name"] !== "string" ||
        entry["name"].length < 1 ||
        entry["name"].length > 512 ||
        entry["name"].includes("\u0000"),
    )
  )
    throw cliError("client-config-invalid");
  const matches = value.filter(
    (entry) => record(entry) && entry["name"] === serverName,
  );
  if (matches.length > 1) throw cliError("client-config-invalid");
  const match = matches[0];
  if (match === undefined) return null;
  // A named entry without a valid transport is still occupied/foreign. Only
  // true name absence is permission to invoke Codex's overwrite-capable add.
  return record(match) && "transport" in match ? match["transport"] : match;
}

async function inspectClaudeRegistration(
  path: string,
  serverName: string,
): Promise<unknown | null> {
  const file = await readTextFile(path, true);
  if (file === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(file.text) as unknown;
  } catch {
    throw cliError("client-config-invalid");
  }
  if (!record(value)) throw cliError("client-config-invalid");
  const servers = value["mcpServers"];
  if (servers === undefined) return null;
  if (!record(servers)) throw cliError("client-config-invalid");
  return serverName in servers ? servers[serverName] : null;
}

function sameStdioRegistration(
  value: unknown,
  command: string,
  args: readonly string[],
): boolean {
  return (
    record(value) &&
    value["type"] === "stdio" &&
    value["command"] === command &&
    Array.isArray(value["args"]) &&
    value["args"].length === args.length &&
    value["args"].every((item, index) => item === args[index]) &&
    (value["cwd"] === undefined || value["cwd"] === null) &&
    emptyEnvironment(value["env"]) &&
    (value["env_vars"] === undefined ||
      (Array.isArray(value["env_vars"]) && value["env_vars"].length === 0))
  );
}

function emptyEnvironment(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (record(value) && Object.keys(value).length === 0)
  );
}

const clientMutationQueues = new Map<string, Promise<void>>();

async function serializeClientMutation(
  receiptPath: string,
  operation: () => Promise<void>,
): Promise<void> {
  const mutationScope = join(
    dirname(receiptPath),
    ".memory-cortex-client-mutation",
  );
  const previous = clientMutationQueues.get(mutationScope) ?? Promise.resolve();
  const current = previous
    .catch(() => undefined)
    .then(async () => {
      const release = await acquireClientMutationLock(mutationScope);
      try {
        await operation();
      } finally {
        await release();
      }
    });
  clientMutationQueues.set(mutationScope, current);
  try {
    await current;
  } finally {
    if (clientMutationQueues.get(mutationScope) === current)
      clientMutationQueues.delete(mutationScope);
  }
}

interface ClientMutationLock {
  readonly format: "memory-cortex/client-mutation-lock";
  readonly version: 1;
  readonly pid: number;
  readonly nonce: string;
}

async function acquireClientMutationLock(
  receiptPath: string,
): Promise<() => Promise<void>> {
  const lockPath = `${receiptPath}.lock`;
  const nonce = randomBytes(32).toString("hex");
  const value: ClientMutationLock = {
    format: "memory-cortex/client-mutation-lock",
    version: 1,
    pid: process.pid,
    nonce,
  };
  const serialized = `${JSON.stringify(value)}\n`;
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const candidate = `${lockPath}.${process.pid}.${nonce}.tmp`;
  let handle;
  try {
    handle = await open(
      candidate,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(serialized, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    for (let attempt = 0; attempt < LOCK_RETRY_COUNT; attempt += 1) {
      try {
        await link(candidate, lockPath);
        return async () => {
          const current = await readClientMutationLock(lockPath);
          if (current === null || current.nonce !== nonce)
            throw cliError("client-config-conflict");
          await rm(lockPath);
        };
      } catch (error) {
        if (!nodeError(error, "EEXIST"))
          throw cliError("client-config-invalid");
        const owner = await readClientMutationLock(lockPath).catch(() => null);
        if (owner !== null && !processIsAlive(owner.pid)) {
          const current = await readClientMutationLock(lockPath).catch(
            () => null,
          );
          if (current !== null && current.nonce === owner.nonce)
            await rm(lockPath).catch(() => undefined);
        }
        if (attempt + 1 < LOCK_RETRY_COUNT)
          await delay(LOCK_RETRY_MILLISECONDS);
      }
    }
    throw cliError("client-config-conflict");
  } finally {
    await handle?.close().catch(() => undefined);
    await rm(candidate, { force: true }).catch(() => undefined);
  }
}

async function readClientMutationLock(
  path: string,
): Promise<ClientMutationLock | null> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.nlink < 1 ||
      metadata.nlink > 2 ||
      (metadata.mode & 0o777) !== 0o600 ||
      metadata.size < 1 ||
      metadata.size > MAX_LOCK_BYTES
    )
      throw cliError("client-config-invalid");
    const buffer = Buffer.alloc(metadata.size + 1);
    const read = await handle.read(buffer, 0, buffer.byteLength, 0);
    if (read.bytesRead !== metadata.size)
      throw cliError("client-config-invalid");
    const value = JSON.parse(
      buffer.subarray(0, read.bytesRead).toString("utf8"),
    ) as unknown;
    if (
      !record(value) ||
      Object.keys(value).sort().join(",") !== "format,nonce,pid,version" ||
      value["format"] !== "memory-cortex/client-mutation-lock" ||
      value["version"] !== 1 ||
      !Number.isSafeInteger(value["pid"]) ||
      (value["pid"] as number) < 1 ||
      typeof value["nonce"] !== "string" ||
      !/^[a-f0-9]{64}$/.test(value["nonce"])
    )
      throw cliError("client-config-invalid");
    return value as unknown as ClientMutationLock;
  } catch (error) {
    if (nodeError(error, "ENOENT")) return null;
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    throw cliError("client-config-invalid");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !nodeError(error, "ESRCH");
  }
}

async function readReceipt(path: string): Promise<ClientReceipt | null> {
  const file = await readTextFile(path, true);
  if (file === null) return null;
  return parseClientReceipt(file.text);
}

async function readHookConvergenceReceipt(
  options: ClaudeHookConvergenceOptions,
): Promise<ClientReceipt | null> {
  const file = await readTextFile(options.receiptPath, true);
  if (file === null) return null;
  const receipt = parseClientReceipt(file.text);
  if (receipt.installId !== options.installId)
    throw cliError("client-config-conflict");
  if (!receiptCorroboratesClaudeHooks(receipt)) return null;
  if (file.mode !== 0o600 || !validReceiptRuntime(receipt))
    throw cliError("client-config-conflict");
  quoteHookPath(receipt.runtimeCommand);
  quoteHookPath(receipt.runtimeScript);
  return receipt;
}

function receiptCorroboratesClaudeHooks(receipt: ClientReceipt): boolean {
  return receipt.claude.includes(
    clientServerName(receipt.installId, receipt.hookSpaceKey),
  );
}

function parseClientReceipt(text: string): ClientReceipt {
  try {
    const value = JSON.parse(text) as unknown;
    if (
      !record(value) ||
      value["format"] !== "memory-cortex/client-registration" ||
      value["version"] !== 3 ||
      typeof value["installId"] !== "string" ||
      !safeStringArray(value["codex"]) ||
      !safeStringArray(value["claude"]) ||
      typeof value["hookSpaceKey"] !== "string" ||
      !/^space-[1-9][0-9]*$/.test(value["hookSpaceKey"]) ||
      typeof value["runtimeCommand"] !== "string" ||
      typeof value["runtimeScript"] !== "string" ||
      Object.keys(value).length !== 8
    )
      throw new Error();
    return value as unknown as ClientReceipt;
  } catch {
    throw cliError("client-config-invalid");
  }
}

async function requireSuccess(
  operation: Promise<{
    readonly exitCode: number;
    readonly stdoutTruncated?: boolean | undefined;
    readonly stderrTruncated?: boolean | undefined;
  }>,
): Promise<void> {
  try {
    const result = await operation;
    if (
      result.exitCode !== 0 ||
      result.stdoutTruncated === true ||
      result.stderrTruncated === true
    )
      throw cliError("client-config-invalid");
  } catch (error) {
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    throw cliError("client-config-invalid");
  }
}

interface TextFile {
  readonly text: string;
  readonly bytes: Buffer;
  readonly mode: number;
}

function sameTextFileSnapshot(
  left: TextFile | null,
  right: TextFile | null,
): boolean {
  return left === null
    ? right === null
    : right !== null && left.bytes.equals(right.bytes);
}

async function readTextFile(
  path: string,
  missingAllowed: boolean,
): Promise<TextFile | null> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      metadata.size > MAX_FILE_BYTES ||
      (metadata.mode & 0o022) !== 0
    )
      throw cliError("client-config-invalid");
    const buffer = Buffer.alloc(metadata.size + 1);
    const read = await handle.read(buffer, 0, buffer.byteLength, 0);
    if (read.bytesRead !== metadata.size)
      throw cliError("client-config-invalid");
    const bytes = buffer.subarray(0, read.bytesRead);
    return {
      text: bytes.toString("utf8"),
      bytes,
      mode: metadata.mode & 0o777,
    };
  } catch (error) {
    if (missingAllowed && nodeError(error, "ENOENT")) return null;
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    throw cliError("client-config-invalid");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function writeJsonAtomic(
  path: string,
  value: unknown,
  mode: number,
): Promise<void> {
  await writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`, mode);
}

async function writeClientReceipt(
  path: string,
  receipt: ClientReceipt,
): Promise<void> {
  await writeJsonAtomic(path, receipt, 0o600);
}

async function writeTextAtomic(
  path: string,
  value: string,
  mode: number,
): Promise<void> {
  if (Buffer.byteLength(value, "utf8") > MAX_FILE_BYTES)
    throw cliError("client-config-invalid");
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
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
    await handle.writeFile(value, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
  } catch {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw cliError("client-config-invalid");
  }
}

function assertInstallId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value))
    throw cliError("client-config-invalid");
}
function assertSpaces(
  spaces: readonly { readonly key: string; readonly displayName: string }[],
): void {
  if (
    spaces.length < 1 ||
    spaces.length > 32 ||
    spaces.some(
      ({ key, displayName }) =>
        !/^space-[1-9][0-9]*$/.test(key) ||
        displayName.length < 1 ||
        displayName.length > 128,
    ) ||
    new Set(spaces.map(({ key }) => key)).size !== spaces.length
  )
    throw cliError("client-config-invalid");
}
function assertClaudeConfigPath(
  options: Pick<ClientRegistrationOptions, "clients" | "claudeMcpConfigPath">,
): void {
  if (!options.clients.includes("claude-code")) return;
  if (
    options.claudeMcpConfigPath === undefined ||
    !isAbsolute(options.claudeMcpConfigPath)
  )
    throw cliError("client-config-invalid");
  safeRuntimePath(options.claudeMcpConfigPath);
}

function assertClaudeHookRuntime(
  options: Pick<
    ClientRegistrationOptions,
    "claudeSettingsPath" | "clients" | "runtimeCommand" | "runtimeScript"
  >,
): void {
  if (
    !options.clients.includes("claude-code") ||
    options.claudeSettingsPath === undefined
  )
    return;
  assertAbsoluteConfigPath(options.claudeSettingsPath);
  quoteHookPath(options.runtimeCommand);
  quoteHookPath(options.runtimeScript);
}

function assertAbsoluteConfigPath(path: string): void {
  if (!isAbsolute(path)) throw cliError("client-config-invalid");
  safeRuntimePath(path);
}
function safeStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 32 &&
    value.every((item) => typeof item === "string" && safeClientName(item)) &&
    new Set(value).size === value.length
  );
}
function safeClientName(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(value);
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nodeError(value: unknown, code: string): boolean {
  return value instanceof Error && "code" in value && value.code === code;
}

function assertAbsoluteRuntime(command: string, script: string): void {
  if (!isAbsolute(command) || !isAbsolute(script))
    throw cliError("client-config-invalid");
  safeRuntimePath(command);
  safeRuntimePath(script);
}

function safeRuntimePath(value: string): void {
  if (
    value.length > 4_096 ||
    [...value].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  )
    throw cliError("client-config-invalid");
}
