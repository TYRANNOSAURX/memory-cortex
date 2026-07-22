import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalSnapshotService } from "@memory-cortex/local-backup";
import { afterEach, describe, expect, it } from "vitest";

import {
  executeLocalCommand,
  type LocalCliExecutionDependencies,
  type LocalDurableRuntimePort,
  type LocalSchedulerPort,
} from "../src/local-cli-runner.js";
import type { InstalledLocalRuntimeConfig } from "../src/local-runtime-config.js";
import { composeConfiguredLocalRuntime } from "../src/local-runtime-node.js";
import type {
  ChildProcessRequest,
  ChildProcessResult,
  ChildProcessRunner,
} from "../src/os-credentials.js";

type ActivationStep =
  NonNullable<LocalCliExecutionDependencies["activationCheckpoint"]> extends (
    step: infer Step,
  ) => Promise<void>
    ? Step
    : never;

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("lost-install activation retry", () => {
  it.each<ActivationStep>([
    "restore",
    "config",
    "credentials",
    "runtime",
    "clients",
    "scheduler",
  ])("resumes the exact activation after a crash at %s", async (step) => {
    const fixture = await createFixture();
    const preview = await fixture.execute([
      "restore",
      "local",
      "--from",
      fixture.snapshot,
      "--to",
      fixture.target,
      "--activate",
    ]);
    expect(preview.exitCode, preview.stdout).toBe(0);
    const approval = (
      JSON.parse(preview.stdout) as {
        activation: { approveWith: string };
      }
    ).activation.approveWith;
    const command = [
      "restore",
      "local",
      "--from",
      fixture.snapshot,
      "--to",
      fixture.target,
      "--activate",
      "--approve",
      approval,
      "--yes",
    ] as const;

    fixture.failOnceAt(step);
    const interrupted = await fixture.execute(command);
    expect(interrupted.exitCode).toBe(1);
    expect(JSON.parse(interrupted.stdout)).toMatchObject({
      ok: false,
      code: "operation-failed",
    });

    const resumed = await fixture.execute(command);
    expect(resumed.exitCode, resumed.stdout).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({
      status: "activated",
      activationResumed: true,
      activationState: "complete",
    });
    expect(fixture.scheduler.installed).toBe(true);

    const replay = await fixture.execute(command);
    expect(replay.exitCode, replay.stdout).toBe(0);
    expect(JSON.parse(replay.stdout)).toMatchObject({
      status: "activated",
      activationResumed: true,
      activationState: "complete",
    });
    const activationFiles = (await readdir(fixture.state)).filter((name) =>
      name.includes(".restore-activation-"),
    );
    expect(activationFiles).toHaveLength(1);
    expect(
      JSON.parse(
        await readFile(join(fixture.state, activationFiles[0]!), "utf8"),
      ),
    ).toMatchObject({ status: "complete", credentialsReset: true });
  });
});

async function createFixture(): Promise<{
  readonly root: string;
  readonly state: string;
  readonly snapshot: string;
  readonly target: string;
  readonly scheduler: MemoryScheduler;
  execute(argv: readonly string[]): ReturnType<typeof executeLocalCommand>;
  failOnceAt(step: ActivationStep): void;
}> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-activation-retry-"));
  roots.push(root);
  await chmod(root, 0o700);
  const home = join(root, "home");
  const state = join(home, ".memory-cortex");
  await mkdir(home, { mode: 0o700 });
  const claudeConfig = join(home, ".claude.json");
  const durable = new MemoryDurable(join(state, "runtime", "bin.js"));
  const scheduler = new MemoryScheduler();
  const runner = new ClaudeRegistrationRunner(claudeConfig);
  let failure: ActivationStep | null = null;
  let failed = false;
  const dependencies: LocalCliExecutionDependencies = {
    stateDirectory: state,
    homeDirectory: home,
    platform: "linux",
    processRunner: runner,
    durableRuntime: () => durable,
    compose: composeConfiguredLocalRuntime,
    scheduler: () => scheduler,
    claudeMcpConfigPath: claudeConfig,
    claudeSettingsPath: join(home, ".claude", "settings.json"),
    instructionPath: join(home, ".claude", "MEMORY-CORTEX.md"),
    now: () => new Date("2032-03-04T05:06:07.000Z"),
    activationCheckpoint: async (step) => {
      if (failure === step && !failed) {
        failed = true;
        throw new Error(`injected ${step} crash`);
      }
    },
  };
  const execute = (argv: readonly string[]) =>
    executeLocalCommand(argv, dependencies);
  const initialized = await execute([
    "init",
    "local",
    "--profile",
    "exact-only",
    "--client",
    "generic-mcp",
    "--yes",
  ]);
  expect(initialized.exitCode, initialized.stdout).toBe(0);
  const configPath = join(state, "local.local.json");
  const original = JSON.parse(
    await readFile(configPath, "utf8"),
  ) as InstalledLocalRuntimeConfig;
  const recovered: InstalledLocalRuntimeConfig = {
    ...original,
    clients: ["claude-code"],
  };
  const snapshot = join(root, "snapshot");
  await new LocalSnapshotService().create({
    sourceRoot: original.dataRoot,
    snapshotRoot: snapshot,
    recoveryMetadata: recovered,
  });
  await unlink(configPath);

  return {
    root,
    state,
    snapshot,
    target: join(root, "activated-data"),
    scheduler,
    execute,
    failOnceAt(step) {
      failure = step;
      failed = false;
    },
  };
}

class MemoryDurable implements LocalDurableRuntimePort {
  installed = false;

  constructor(private readonly script: string) {}

  async install() {
    this.installed = true;
    return this.launch();
  }

  async repair() {
    this.installed = true;
    return this.launch();
  }

  async update() {
    this.installed = true;
    return this.launch();
  }

  async verify() {
    return this.installed;
  }

  async uninstall() {
    this.installed = false;
  }

  launch() {
    return { command: process.execPath, argsPrefix: [this.script] as const };
  }

  vectorExtensionPath(): string {
    throw new Error("Exact-only must not resolve a vector extension");
  }
}

class MemoryScheduler implements LocalSchedulerPort {
  installed = false;

  async install() {
    this.installed = true;
  }

  async repair() {
    this.installed = true;
  }

  async verify() {
    return this.installed;
  }

  async uninstall() {
    this.installed = false;
  }
}

class ClaudeRegistrationRunner implements ChildProcessRunner {
  constructor(private readonly configPath: string) {}

  async run(request: ChildProcessRequest): Promise<ChildProcessResult> {
    if (
      request.command !== "claude" ||
      request.args[0] !== "mcp" ||
      request.args[1] !== "add"
    ) {
      return {
        exitCode: 1,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
      };
    }
    const separator = request.args.indexOf("--");
    const name = request.args[4];
    const command = request.args[separator + 1];
    if (separator < 0 || name === undefined || command === undefined) {
      throw new Error("invalid fake Claude registration");
    }
    await writeFile(
      this.configPath,
      `${JSON.stringify(
        {
          mcpServers: {
            [name]: {
              type: "stdio",
              command,
              args: request.args.slice(separator + 2),
            },
          },
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    return {
      exitCode: 0,
      stdout: new Uint8Array(),
      stderr: new Uint8Array(),
    };
  }
}
