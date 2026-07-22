import { createHash } from "node:crypto";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { chmod, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";

import type { ChildProcessRunner } from "./os-credentials.js";
import { cliError } from "./errors.js";

const MAX_FILE_BYTES = 128 * 1_024;
const MAX_DIAGNOSTIC_BYTES = 64 * 1_024;
const DIAGNOSTIC_RESET_AT_BYTES = 32 * 1_024;
const MAX_SCHEDULER_STATUS_BYTES = 16 * 1_024;
const MAX_INSTALLER_PATH_BYTES = 64 * 1_024;

const STANDARD_PATHS = Object.freeze({
  darwin: Object.freeze([
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ]),
  linux: Object.freeze([
    "/usr/local/bin",
    "/usr/local/sbin",
    "/usr/bin",
    "/usr/sbin",
    "/bin",
    "/sbin",
  ]),
});

interface SchedulerReceipt {
  readonly format: "memory-cortex/scheduler-receipt";
  readonly version: 1;
  readonly installId: string;
  readonly platform: "darwin" | "linux";
  readonly servicePath: string;
  readonly timerPath: string | null;
  readonly serviceHash: string;
  readonly timerHash: string | null;
  readonly unitName: string;
  /**
   * The Codex executable this install committed to at install/repair time.
   *
   * Desired scheduler state must never be re-derived from the ambient process
   * PATH: a machine with more than one `codex` on PATH would otherwise produce
   * different plist bytes per invoking shell, so `verify()` would report drift
   * purely as a function of who ran it and `repair()` would invert which shell
   * passes. Recording the resolved decision makes verification an assertion
   * against an auditable contract instead of a fresh guess.
   *
   * `null` means "this install runs no Codex" — either a non-hybrid profile, or
   * a legacy receipt written before this field existed (see `readReceipt`).
   */
  readonly codexCommand: string | null;
}

export class ConnectorScheduler {
  readonly #codexCommand: string | null;

  constructor(
    private readonly options: {
      readonly installId: string;
      readonly platform: NodeJS.Platform;
      readonly homeDirectory: string;
      readonly stateDirectory: string;
      readonly command: string;
      readonly args: readonly string[];
      readonly runner: ChildProcessRunner;
      readonly uid?: number | undefined;
      readonly codexCommand?: string | null | undefined;
      readonly codexRequired?: boolean | undefined;
    },
  ) {
    safeId(options.installId);
    safeArgument(options.command);
    options.args.forEach(safeArgument);
    if (
      !isAbsolute(options.command) ||
      !isAbsolute(options.homeDirectory) ||
      !isAbsolute(options.stateDirectory)
    )
      throw cliError("client-config-invalid");
    if (options.platform !== "darwin" && options.platform !== "linux")
      throw cliError("deployment-unavailable");
    if (options.codexCommand !== undefined && options.codexCommand !== null) {
      validateCodexCommand(options.codexCommand);
      this.#codexCommand = options.codexCommand;
    } else {
      this.#codexCommand = null;
    }
    if (this.#codexCommand !== null && options.codexRequired !== true)
      throw cliError("client-config-invalid");
    // Fail fast at construction when this install's own inputs cannot produce a
    // valid service PATH, preserving the pre-existing error timing even though
    // the value itself is now derived per-operation in #desired().
    schedulerEnvironmentPath(
      options.command,
      options.platform,
      this.#codexCommand,
    );
  }

  async install(): Promise<void> {
    const desired = this.#desired(this.#codexCommand);
    const prior = await readReceipt(this.#receiptPath());
    if (prior !== null) {
      if (!sameReceiptIdentity(prior, desired.receipt))
        throw cliError("client-config-conflict");
      if (await this.verify()) return;
      if (!sameReceipt(prior, desired.receipt)) {
        await this.repair();
        return;
      }
    }
    if (!(await this.#codexHealthy(this.#codexCommand)))
      throw cliError("deployment-unavailable");
    await assertAbsentOrOwned(desired.servicePath, desired.service);
    if (desired.timerPath !== null && desired.timer !== null)
      await assertAbsentOrOwned(desired.timerPath, desired.timer);
    await ensureDiagnosticFiles(
      this.options.stateDirectory,
      this.options.installId,
    );
    await writeTextAtomic(desired.servicePath, desired.service, 0o600);
    if (desired.timerPath !== null && desired.timer !== null)
      await writeTextAtomic(desired.timerPath, desired.timer, 0o600);
    try {
      await this.#activate(desired.receipt);
      await writeJsonAtomic(this.#receiptPath(), desired.receipt, 0o600);
    } catch (error) {
      await this.#deactivate(desired.receipt).catch(() => undefined);
      await removeOwned(desired.servicePath, desired.service);
      if (desired.timerPath !== null && desired.timer !== null)
        await removeOwned(desired.timerPath, desired.timer);
      throw error;
    }
  }

  async verify(): Promise<boolean> {
    const receipt = await readReceipt(this.#receiptPath());
    if (receipt === null) return false;
    // A hybrid install whose receipt records no Codex predates this field (or
    // was tampered with). Its recorded decision is unknowable, so it cannot be
    // asserted; one `repair` re-decides and records. Never fall back to the
    // ambient PATH here — that is exactly the drift this gate must not have.
    if (this.options.codexRequired === true && receipt.codexCommand === null)
      return false;
    const desired = this.#desired(receipt.codexCommand);
    if (!sameReceipt(receipt, desired.receipt)) return false;
    if ((await readText(desired.servicePath, true)) !== desired.service)
      return false;
    if (
      desired.timerPath !== null &&
      ((await readText(desired.timerPath, true)) !== desired.timer ||
        receipt.timerHash !== sha256(desired.timer ?? ""))
    )
      return false;
    if (
      !(await verifyDiagnosticFiles(
        this.options.stateDirectory,
        this.options.installId,
      ))
    )
      return false;
    const schedulerHealthy =
      this.options.platform === "darwin"
        ? verifyLaunchdHealth(
            await this.options.runner.run({
              command: "launchctl",
              args: ["print", `${this.#launchDomain()}/${receipt.unitName}`],
            }),
          )
        : verifySystemdHealth(
            await this.options.runner.run({
              command: "systemctl",
              args: ["--user", "is-enabled", `${receipt.unitName}.timer`],
            }),
            await this.options.runner.run({
              command: "systemctl",
              args: ["--user", "is-active", `${receipt.unitName}.timer`],
            }),
            await this.options.runner.run({
              command: "systemctl",
              args: [
                "--user",
                "show",
                `${receipt.unitName}.service`,
                "--property=Result",
                "--property=ExecMainStatus",
                "--no-pager",
              ],
            }),
          );
    return schedulerHealthy && (await this.#codexHealthy(receipt.codexCommand));
  }

  async repair(): Promise<void> {
    const desired = this.#desired(this.#codexCommand);
    const prior = await readReceipt(this.#receiptPath());
    if (prior !== null) {
      if (!sameReceiptIdentity(prior, desired.receipt))
        throw cliError("client-config-conflict");
      await assertAbsentOrOwnedHash(prior.servicePath, prior.serviceHash);
      if (prior.timerPath !== null && prior.timerHash !== null)
        await assertAbsentOrOwnedHash(prior.timerPath, prior.timerHash);
    } else {
      await assertAbsentOrOwned(desired.servicePath, desired.service);
      if (desired.timerPath !== null && desired.timer !== null)
        await assertAbsentOrOwned(desired.timerPath, desired.timer);
    }
    if (!(await this.#codexHealthy(this.#codexCommand)))
      throw cliError("deployment-unavailable");
    await this.#deactivate(prior ?? desired.receipt).catch(() => undefined);
    await ensureDiagnosticFiles(
      this.options.stateDirectory,
      this.options.installId,
    );
    await writeTextAtomic(desired.servicePath, desired.service, 0o600);
    if (desired.timerPath !== null && desired.timer !== null)
      await writeTextAtomic(desired.timerPath, desired.timer, 0o600);
    await this.#activate(desired.receipt);
    await writeJsonAtomic(this.#receiptPath(), desired.receipt, 0o600);
  }

  async uninstall(): Promise<void> {
    const receipt = await readReceipt(this.#receiptPath());
    if (receipt === null) return;
    const desired = this.#desired(receipt.codexCommand);
    if (!sameReceiptIdentity(receipt, desired.receipt))
      throw cliError("client-config-conflict");
    await this.#deactivate(receipt);
    await removeOwnedHash(receipt.servicePath, receipt.serviceHash);
    if (receipt.timerPath !== null && receipt.timerHash !== null)
      await removeOwnedHash(receipt.timerPath, receipt.timerHash);
    await removeDiagnosticFiles(
      this.options.stateDirectory,
      this.options.installId,
    );
    await rm(this.#receiptPath(), { force: true });
  }

  /**
   * Build the desired on-disk state for a given Codex decision.
   *
   * install/repair pass the freshly discovered command (they are the operations
   * that MAKE the decision). verify passes the command recorded in the receipt
   * (it ASSERTS the decision that was made).
   */
  #desired(codexCommand: string | null): {
    readonly servicePath: string;
    readonly timerPath: string | null;
    readonly service: string;
    readonly timer: string | null;
    readonly receipt: SchedulerReceipt;
  } {
    const platform = this.options.platform;
    if (platform !== "darwin" && platform !== "linux")
      throw cliError("deployment-unavailable");
    const environmentPath = schedulerEnvironmentPath(
      this.options.command,
      platform,
      codexCommand,
    );
    const suffix = createHash("sha256")
      .update("memory-cortex:scheduler:v1\0")
      .update(this.options.installId)
      .digest("hex")
      .slice(0, 20);
    if (this.options.platform === "darwin") {
      const unitName = `com.memory-cortex.connector.${suffix}`;
      const servicePath = join(
        this.options.homeDirectory,
        "Library",
        "LaunchAgents",
        `${unitName}.plist`,
      );
      const service = launchdPlist(
        unitName,
        this.options.command,
        this.options.args,
        diagnosticPaths(this.options.stateDirectory, this.options.installId),
        environmentPath,
      );
      return {
        servicePath,
        timerPath: null,
        service,
        timer: null,
        receipt: receipt(
          this.options.installId,
          "darwin",
          servicePath,
          null,
          service,
          null,
          unitName,
          codexCommand,
        ),
      };
    }
    const unitName = `memory-cortex-connector-${suffix}`;
    const directory = join(
      this.options.homeDirectory,
      ".config",
      "systemd",
      "user",
    );
    const servicePath = join(directory, `${unitName}.service`);
    const timerPath = join(directory, `${unitName}.timer`);
    const service = systemdService(
      this.options.command,
      this.options.args,
      this.options.stateDirectory,
      diagnosticPaths(this.options.stateDirectory, this.options.installId),
      environmentPath,
    );
    const timer = systemdTimer(unitName);
    return {
      servicePath,
      timerPath,
      service,
      timer,
      receipt: receipt(
        this.options.installId,
        "linux",
        servicePath,
        timerPath,
        service,
        timer,
        unitName,
        codexCommand,
      ),
    };
  }

  async #activate(receipt: SchedulerReceipt): Promise<void> {
    const operations =
      receipt.platform === "darwin"
        ? [
            {
              command: "launchctl",
              args: ["bootstrap", this.#launchDomain(), receipt.servicePath],
            },
          ]
        : [
            { command: "systemctl", args: ["--user", "daemon-reload"] },
            {
              command: "systemctl",
              args: ["--user", "start", `${receipt.unitName}.service`],
            },
            {
              command: "systemctl",
              args: ["--user", "enable", "--now", `${receipt.unitName}.timer`],
            },
          ];
    for (const operation of operations) {
      if ((await this.options.runner.run(operation)).exitCode !== 0)
        throw cliError("client-config-invalid");
    }
  }

  async #deactivate(receipt: SchedulerReceipt): Promise<void> {
    const operations =
      receipt.platform === "darwin"
        ? [
            {
              command: "launchctl",
              args: ["bootout", this.#launchDomain(), receipt.servicePath],
            },
          ]
        : [
            {
              command: "systemctl",
              args: ["--user", "disable", "--now", `${receipt.unitName}.timer`],
            },
            { command: "systemctl", args: ["--user", "daemon-reload"] },
          ];
    for (const operation of operations) {
      const result = await this.options.runner.run(operation);
      if (
        result.exitCode !== 0 &&
        result.exitCode !== 5 &&
        !(receipt.platform === "darwin" && result.exitCode === 3)
      )
        throw cliError("client-config-invalid");
    }
  }

  async #codexHealthy(codexCommand: string | null): Promise<boolean> {
    if (this.options.codexRequired !== true) return true;
    // A recorded Codex that has since been removed fails here, honestly, as a
    // health failure — rather than silently re-resolving to a different binary
    // and presenting the substitution as drift.
    if (codexCommand === null || !executableFile(codexCommand)) return false;
    try {
      const result = await this.options.runner.run({
        command: codexCommand,
        args: ["login", "status"],
      });
      return (
        result.exitCode === 0 &&
        result.stdoutTruncated !== true &&
        result.stderrTruncated !== true &&
        result.stdout.byteLength <= MAX_SCHEDULER_STATUS_BYTES &&
        (result.stderr?.byteLength ?? 0) <= MAX_SCHEDULER_STATUS_BYTES
      );
    } catch {
      return false;
    }
  }

  #launchDomain(): string {
    const uid = this.options.uid ?? process.getuid?.();
    if (!Number.isSafeInteger(uid) || (uid as number) < 0)
      throw cliError("client-config-invalid");
    return `gui/${uid}`;
  }

  #receiptPath(): string {
    return join(
      this.options.stateDirectory,
      `${this.options.installId}.scheduler.json`,
    );
  }
}

/**
 * Resolve the durable Codex executable from the installer process PATH without
 * retaining the rest of that PATH. Project-local and npx shims are skipped
 * because their directories are not stable enough for a background service.
 */
export function discoverCodexExecutable(
  installerPath: string | undefined,
): string | null {
  if (
    installerPath === undefined ||
    installerPath.length === 0 ||
    Buffer.byteLength(installerPath, "utf8") > MAX_INSTALLER_PATH_BYTES
  )
    return null;
  const visited = new Set<string>();
  for (const rawDirectory of installerPath.split(":")) {
    if (!validPathEntry(rawDirectory)) continue;
    const directory = normalize(rawDirectory);
    if (visited.has(directory) || ephemeralExecutablePath(directory)) continue;
    visited.add(directory);
    const candidate = join(directory, "codex");
    if (!executableFile(candidate)) continue;
    let target: string;
    try {
      target = realpathSync(candidate);
    } catch {
      continue;
    }
    if (
      !isAbsolute(target) ||
      !validPathEntry(dirname(target)) ||
      ephemeralExecutablePath(target)
    )
      continue;
    return candidate;
  }
  return null;
}

function schedulerEnvironmentPath(
  nodeCommand: string,
  platform: "darwin" | "linux",
  codexCommand: string | null,
): string {
  const entries = [
    dirname(nodeCommand),
    ...(codexCommand === null ? [] : [dirname(codexCommand)]),
    ...STANDARD_PATHS[platform],
  ];
  const unique: string[] = [];
  for (const value of entries) {
    const normalized = normalize(value);
    if (!validPathEntry(normalized)) throw cliError("client-config-invalid");
    if (!unique.includes(normalized)) unique.push(normalized);
  }
  const value = unique.join(":");
  safeArgument(value);
  return value;
}

function validateCodexCommand(command: string): void {
  safeArgument(command);
  if (
    !isAbsolute(command) ||
    basename(command) !== "codex" ||
    !validPathEntry(dirname(command)) ||
    ephemeralExecutablePath(command)
  )
    throw cliError("client-config-invalid");
}

function validPathEntry(value: string): boolean {
  return (
    isAbsolute(value) &&
    value.length > 0 &&
    value.length <= 4_096 &&
    !value.includes(":") &&
    ![...value].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  );
}

function ephemeralExecutablePath(value: string): boolean {
  const segments = value.split("/");
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (
      segment === "_npx" ||
      (segment !== undefined && /^npx-[A-Za-z0-9]/u.test(segment)) ||
      (segment === "node_modules" && segments[index + 1] === ".bin") ||
      (segment === ".codex" && segments[index + 1] === "tmp")
    )
      return true;
  }
  return false;
}

function executableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function receipt(
  installId: string,
  platform: "darwin" | "linux",
  servicePath: string,
  timerPath: string | null,
  service: string,
  timer: string | null,
  unitName: string,
  codexCommand: string | null,
): SchedulerReceipt {
  return {
    format: "memory-cortex/scheduler-receipt",
    version: 1,
    installId,
    platform,
    servicePath,
    timerPath,
    serviceHash: sha256(service),
    timerHash: timer === null ? null : sha256(timer),
    unitName,
    codexCommand,
  };
}

function launchdPlist(
  label: string,
  command: string,
  args: readonly string[],
  diagnostics: ReturnType<typeof diagnosticPaths>,
  environmentPath: string,
): string {
  const values = [command, ...args]
    .map((value) => `      <string>${xml(value)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${xml(label)}</string>
    <key>ProgramArguments</key>
    <array>
${values}
    </array>
    <key>EnvironmentVariables</key>
    <dict>
      <key>PATH</key>
      <string>${xml(environmentPath)}</string>
    </dict>
    <key>StartInterval</key>
    <integer>900</integer>
    <key>RunAtLoad</key>
    <true/>
    <key>ProcessType</key>
    <string>Background</string>
    <key>StandardOutPath</key>
    <string>${xml(diagnostics.stdout)}</string>
    <key>StandardErrorPath</key>
    <string>${xml(diagnostics.stderr)}</string>
  </dict>
</plist>
`;
}

function systemdService(
  command: string,
  args: readonly string[],
  stateDirectory: string,
  diagnostics: ReturnType<typeof diagnosticPaths>,
  environmentPath: string,
): string {
  const argv = [command, ...args].map(systemdArgument).join(" ");
  return `[Unit]
Description=Memory Cortex background maintenance

[Service]
Type=oneshot
Environment=${systemdArgument(`PATH=${environmentPath}`)}
ExecStart=${argv}
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=${systemdArgument(stateDirectory)}
StandardOutput=${systemdArgument(`append:${diagnostics.stdout}`)}
StandardError=${systemdArgument(`append:${diagnostics.stderr}`)}

`;
}

export async function boundSchedulerDiagnostics(
  stateDirectory: string,
  installId: string,
): Promise<void> {
  const paths = diagnosticPaths(stateDirectory, installId);
  await mkdir(dirname(paths.stdout), { recursive: true, mode: 0o700 });
  await chmod(dirname(paths.stdout), 0o700);
  for (const path of [paths.stdout, paths.stderr]) {
    const handle = await open(
      path,
      constants.O_RDWR |
        constants.O_CREAT |
        constants.O_APPEND |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const metadata = await handle.stat();
      if (
        !metadata.isFile() ||
        metadata.nlink !== 1 ||
        (metadata.mode & 0o777) !== 0o600
      )
        throw cliError("client-config-invalid");
      if (metadata.size > DIAGNOSTIC_RESET_AT_BYTES) await handle.truncate(0);
    } finally {
      await handle.close();
    }
  }
}

function diagnosticPaths(
  stateDirectory: string,
  installId: string,
): {
  readonly stdout: string;
  readonly stderr: string;
} {
  safeId(installId);
  return {
    stdout: join(stateDirectory, "diagnostics", `${installId}.connector.log`),
    stderr: join(
      stateDirectory,
      "diagnostics",
      `${installId}.connector.error.log`,
    ),
  };
}

async function ensureDiagnosticFiles(
  stateDirectory: string,
  installId: string,
): Promise<void> {
  const paths = diagnosticPaths(stateDirectory, installId);
  await mkdir(dirname(paths.stdout), { recursive: true, mode: 0o700 });
  await chmod(dirname(paths.stdout), 0o700);
  for (const path of [paths.stdout, paths.stderr]) {
    let handle;
    try {
      handle = await open(
        path,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_APPEND |
          constants.O_NOFOLLOW,
        0o600,
      );
      const metadata = await handle.stat();
      if (
        !metadata.isFile() ||
        metadata.nlink !== 1 ||
        (metadata.mode & 0o777) !== 0o600 ||
        metadata.size > MAX_DIAGNOSTIC_BYTES
      )
        throw cliError("client-config-invalid");
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
}

async function verifyDiagnosticFiles(
  stateDirectory: string,
  installId: string,
): Promise<boolean> {
  try {
    const paths = diagnosticPaths(stateDirectory, installId);
    for (const path of [paths.stdout, paths.stderr]) {
      const handle = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const metadata = await handle.stat();
        if (
          !metadata.isFile() ||
          metadata.nlink !== 1 ||
          (metadata.mode & 0o777) !== 0o600 ||
          metadata.size > MAX_DIAGNOSTIC_BYTES
        )
          return false;
      } finally {
        await handle.close();
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function removeDiagnosticFiles(
  stateDirectory: string,
  installId: string,
): Promise<void> {
  const paths = diagnosticPaths(stateDirectory, installId);
  for (const path of [paths.stdout, paths.stderr]) {
    const existing = await readText(path, true);
    if (existing === null) continue;
    await rm(path);
  }
}

function systemdTimer(unitName: string): string {
  return `[Unit]
Description=Run Memory Cortex maintenance every 15 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=15min
Persistent=true
Unit=${unitName}.service

[Install]
WantedBy=timers.target
`;
}

function systemdArgument(value: string): string {
  safeArgument(value);
  return `"${value
    .replaceAll("%", "%%")
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')}"`;
}

function verifyLaunchdHealth(
  result: Awaited<ReturnType<ChildProcessRunner["run"]>>,
): boolean {
  const output = boundedStatus(result);
  if (output === null) return false;
  const fields = parseLaunchdFields(output);
  return (
    fields.loaded &&
    (fields.lastExitCode === 0 ||
      (fields.lastExitCode === null && fields.state === "running"))
  );
}

function parseLaunchdFields(output: string): {
  readonly loaded: boolean;
  readonly state: string | null;
  readonly lastExitCode: number | null;
} {
  let state: string | null = null;
  let lastExitCode: number | null = null;
  let depth = 0;
  let structured = false;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const topLevel = structured ? depth === 1 : depth === 0;
    if (topLevel) {
      const stateMatch = /^state = ([A-Za-z][A-Za-z -]{0,63})$/.exec(line);
      if (stateMatch !== null) {
        if (state !== null)
          return { loaded: false, state: null, lastExitCode: null };
        state = stateMatch[1] as string;
      }
      const exit = /^last exit code = (-?[0-9]{1,10})$/.exec(line);
      if (exit !== null) {
        const value = Number(exit[1]);
        if (!Number.isSafeInteger(value) || lastExitCode !== null)
          return { loaded: false, state: null, lastExitCode: null };
        lastExitCode = value;
      }
    }
    const opening = [...rawLine].filter(
      (character) => character === "{",
    ).length;
    const closing = [...rawLine].filter(
      (character) => character === "}",
    ).length;
    if (opening > 0) structured = true;
    depth += opening - closing;
    if (depth < 0) return { loaded: false, state: null, lastExitCode: null };
  }
  if (depth !== 0) return { loaded: false, state: null, lastExitCode: null };
  return { loaded: state !== null, state, lastExitCode };
}

function verifySystemdHealth(
  enabledResult: Awaited<ReturnType<ChildProcessRunner["run"]>>,
  activeResult: Awaited<ReturnType<ChildProcessRunner["run"]>>,
  serviceResult: Awaited<ReturnType<ChildProcessRunner["run"]>>,
): boolean {
  const enabled = boundedStatus(enabledResult)?.trim();
  const active = boundedStatus(activeResult)?.trim();
  const service = boundedStatus(serviceResult);
  if (enabled !== "enabled" || active !== "active" || service === null)
    return false;
  const fields = new Map<string, string>();
  for (const line of service.split(/\r?\n/)) {
    if (line.length === 0) continue;
    const match = /^(Result|ExecMainStatus)=([^\r\n]{0,128})$/.exec(line);
    if (match === null || fields.has(match[1] as string)) return false;
    fields.set(match[1] as string, match[2] as string);
  }
  return (
    fields.get("Result") === "success" && fields.get("ExecMainStatus") === "0"
  );
}

function boundedStatus(
  result: Awaited<ReturnType<ChildProcessRunner["run"]>>,
): string | null {
  if (
    result.exitCode !== 0 ||
    result.stdoutTruncated === true ||
    result.stderrTruncated === true ||
    result.stdout.byteLength > MAX_SCHEDULER_STATUS_BYTES ||
    (result.stderr?.byteLength ?? 0) > MAX_SCHEDULER_STATUS_BYTES
  )
    return null;
  try {
    return new TextDecoder("utf8", { fatal: true }).decode(result.stdout);
  } catch {
    return null;
  }
}
function xml(value: string): string {
  safeArgument(value);
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
function safeArgument(value: string): void {
  if (
    value.length < 1 ||
    value.length > 4_096 ||
    [...value].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  )
    throw cliError("client-config-invalid");
}
function safeId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value))
    throw cliError("client-config-invalid");
}
function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}
function sameReceipt(left: SchedulerReceipt, right: SchedulerReceipt): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameReceiptIdentity(
  left: SchedulerReceipt,
  right: SchedulerReceipt,
): boolean {
  return (
    left.format === right.format &&
    left.version === right.version &&
    left.installId === right.installId &&
    left.platform === right.platform &&
    left.servicePath === right.servicePath &&
    left.timerPath === right.timerPath &&
    left.unitName === right.unitName
  );
}

async function assertAbsentOrOwned(
  path: string,
  expected: string,
): Promise<void> {
  const existing = await readText(path, true);
  if (existing !== null && existing !== expected)
    throw cliError("client-config-conflict");
}
async function removeOwned(path: string, expected: string): Promise<void> {
  const existing = await readText(path, true);
  if (existing === null) return;
  if (existing !== expected) throw cliError("client-config-conflict");
  await rm(path);
}

async function removeOwnedHash(
  path: string,
  expectedHash: string,
): Promise<void> {
  const existing = await readText(path, true);
  if (existing === null) return;
  if (sha256(existing) !== expectedHash)
    throw cliError("client-config-conflict");
  await rm(path);
}

async function assertAbsentOrOwnedHash(
  path: string,
  expectedHash: string,
): Promise<void> {
  const existing = await readText(path, true);
  if (existing !== null && sha256(existing) !== expectedHash)
    throw cliError("client-config-conflict");
}

async function readText(
  path: string,
  missingAllowed = false,
): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      (metadata.mode & 0o022) !== 0 ||
      metadata.size > MAX_FILE_BYTES
    )
      throw cliError("client-config-invalid");
    const bytes = Buffer.alloc(metadata.size + 1);
    const read = await handle.read(bytes, 0, bytes.byteLength, 0);
    if (read.bytesRead !== metadata.size)
      throw cliError("client-config-invalid");
    return bytes.subarray(0, read.bytesRead).toString("utf8");
  } catch (error) {
    if (missingAllowed && nodeError(error, "ENOENT")) return null;
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    throw cliError("client-config-invalid");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readReceipt(path: string): Promise<SchedulerReceipt | null> {
  const text = await readText(path, true);
  if (text === null) return null;
  const value = JSON.parse(text) as unknown;
  const keys = record(value) ? Object.keys(value).sort().join(",") : "";
  // Receipts written before the Codex decision was recorded omit the field.
  // Accept them so an upgrade never hard-crashes an existing install; they
  // normalize to a null decision, which a hybrid install treats as
  // unverifiable and resolves with exactly one `repair`.
  const legacy =
    keys ===
    "format,installId,platform,serviceHash,servicePath,timerHash,timerPath,unitName,version";
  if (
    !record(value) ||
    (!legacy &&
      keys !==
        "codexCommand,format,installId,platform,serviceHash,servicePath,timerHash,timerPath,unitName,version") ||
    value["format"] !== "memory-cortex/scheduler-receipt" ||
    value["version"] !== 1 ||
    typeof value["installId"] !== "string" ||
    (value["platform"] !== "darwin" && value["platform"] !== "linux") ||
    typeof value["servicePath"] !== "string" ||
    (value["timerPath"] !== null && typeof value["timerPath"] !== "string") ||
    typeof value["serviceHash"] !== "string" ||
    (value["timerHash"] !== null && typeof value["timerHash"] !== "string") ||
    typeof value["unitName"] !== "string" ||
    (!legacy &&
      value["codexCommand"] !== null &&
      typeof value["codexCommand"] !== "string")
  )
    throw cliError("client-config-invalid");
  const codexCommand = legacy ? null : (value["codexCommand"] as string | null);
  // A recorded command is re-validated on read: it is about to be interpolated
  // into a service unit, so a tampered receipt must fail as invalid config
  // rather than becoming trusted input.
  if (codexCommand !== null) validateCodexCommand(codexCommand);
  // Rebuild in canonical field order so the JSON-serialized receipt comparison
  // is a function of content, not of key ordering on disk.
  return {
    format: "memory-cortex/scheduler-receipt",
    version: 1,
    installId: value["installId"],
    platform: value["platform"],
    servicePath: value["servicePath"],
    timerPath: value["timerPath"],
    serviceHash: value["serviceHash"],
    timerHash: value["timerHash"],
    unitName: value["unitName"],
    codexCommand,
  } as SchedulerReceipt;
}

async function writeJsonAtomic(
  path: string,
  value: unknown,
  mode: number,
): Promise<void> {
  await writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`, mode);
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
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nodeError(value: unknown, code: string): boolean {
  return value instanceof Error && "code" in value && value.code === code;
}
