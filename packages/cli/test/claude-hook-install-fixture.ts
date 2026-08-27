import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";

const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreCompact",
  "SessionEnd",
] as const;

export interface ClaudeHookInstallFixture {
  readonly root: string;
  readonly stateDirectory: string;
  readonly claudeSettingsPath: string;
  /** Register one install's receipt and, optionally, its live hook entries. */
  install(
    installId: string,
    options?: {
      readonly hooks?: boolean;
      readonly generation?: "current" | "current-stale" | "legacy" | "zombie";
    },
  ): Promise<void>;
}

/**
 * Build a state directory that mirrors what `registerClients` leaves on disk.
 *
 * Roots are created under the repository (which lives under the canonical home
 * directory) because the routing policy only accepts strict descendants of
 * home — a temp dir under /tmp would be rejected as unsafe.
 */
export async function claudeHookInstallFixture(
  fixtureRoots: Set<string>,
): Promise<ClaudeHookInstallFixture> {
  const root = await mkdtemp(
    join(await realpath(process.cwd()), ".memory-cortex-hook-guard-"),
  );
  fixtureRoots.add(root);
  const stateDirectory = join(root, "state");
  const claudeSettingsPath = join(root, "settings.json");
  await mkdir(stateDirectory, { mode: 0o700 });
  await writeFile(claudeSettingsPath, `${JSON.stringify({})}\n`, {
    mode: 0o600,
  });

  const runtimeCommand = join(root, "node");
  const runtimeScript = join(root, "cli.js");
  const settings: { hooks: Record<string, unknown[]> } = { hooks: {} };

  return {
    root,
    stateDirectory,
    claudeSettingsPath,
    async install(installId, options) {
      await writeFile(
        join(stateDirectory, `${installId}.clients.json`),
        `${JSON.stringify({
          format: "memory-cortex/client-registration",
          version: 3,
          installId,
          codex: [],
          claude: [`memory-cortex-${installId}-space-1`],
          hookSpaceKey: "space-1",
          runtimeCommand,
          runtimeScript,
        })}\n`,
        { mode: 0o600 },
      );
      if (options?.hooks === false) return;
      for (const event of HOOK_EVENTS) {
        const generation = options?.generation ?? "current";
        const handler =
          generation === "current" || generation === "current-stale"
            ? {
                type: "command",
                command: `"${runtimeCommand}" "${runtimeScript}" hook --install-id ${installId} --space space-1`,
                timeout:
                  generation === "current-stale" && event === "SessionEnd"
                    ? 1
                    : 5,
              }
            : generation === "legacy"
              ? {
                  type: "command",
                  command: runtimeCommand,
                  args: [
                    runtimeScript,
                    "hook",
                    "--install-id",
                    installId,
                    "--space",
                    "space-1",
                  ],
                  ...(event === "SessionEnd" ? { async: true } : {}),
                  timeout: event === "SessionEnd" ? 1 : 5,
                }
              : {
                  type: "command",
                  command: runtimeCommand,
                  timeout: event === "SessionEnd" ? 1 : 5,
                };
        settings.hooks[event] = [
          ...(settings.hooks[event] ?? []),
          { hooks: [handler] },
        ];
      }
      await writeFile(claudeSettingsPath, `${JSON.stringify(settings)}\n`, {
        mode: 0o600,
      });
    },
  };
}
