import type { Readable, Writable } from "node:stream";

import { LocalClaudeHookRuntime } from "@memory-cortex/local-hooks";
import type { PersistentCredentialPort } from "@memory-cortex/adapters-os-credentials";

import { admitClaudeHookInvocation } from "./claude-hook-guard.js";
import {
  localSessionMiningEnabled,
  type InstalledLocalRuntimeConfig,
} from "./local-runtime-config.js";
import {
  composeConfiguredLocalRuntime,
  reconcileConfiguredLocalRestore,
} from "./local-runtime-node.js";

const MAX_HOOK_INPUT_BYTES = 2 * 1_024 * 1_024;
const MAX_HOOK_OUTPUT_BYTES = 8 * 1_024;

/**
 * Direct local Claude hook entrypoint, fail-closed on realm routing.
 *
 * Claude's hook registry is global, so every Claude-enabled installation's hook
 * fires for every session. Each invocation SELF-SELECTS here: it is admitted
 * only if the routing guard can positively justify this installation owning the
 * session. Everything else — including the guard's own failures — returns
 * without touching a ledger.
 *
 * Runtime failures after admission remain fail-open (a hook must never break
 * the user's session), which is why a denial returns rather than throws: a DENY
 * and a CRASH are different outcomes and must stay distinguishable on stderr.
 */
export async function runLocalHookNode(options: {
  readonly config: InstalledLocalRuntimeConfig;
  readonly spaceKey: string;
  readonly input: Readable;
  readonly output: Writable;
  readonly error: Writable;
  readonly stateDirectory: string;
  readonly claudeSettingsPath: string;
  /** Identity from the registered `--install-id` command argument. */
  readonly installId: string;
  readonly vectorExtensionPath?: string | undefined;
  readonly credentials?: PersistentCredentialPort | undefined;
}): Promise<void> {
  let configured:
    Awaited<ReturnType<typeof composeConfiguredLocalRuntime>> | undefined;
  let hook: LocalClaudeHookRuntime | undefined;
  try {
    const raw = JSON.parse(
      await readBounded(options.input, MAX_HOOK_INPUT_BYTES),
    ) as unknown;

    // ORDERING IS THE CONTROL. This sits after the bounded parse and before
    // reconcile/compose, which is where the SQLite ledger is opened and the
    // reconciliation marker is consumed. A denied invocation must reach
    // NEITHER, so this returns instead of falling through.
    const admission = await admitClaudeHookInvocation({
      stateDirectory: options.stateDirectory,
      claudeSettingsPath: options.claudeSettingsPath,
      candidateInstallId: options.installId,
      configInstallId: options.config.installId,
      payload: raw,
      sessionsEnabled: localSessionMiningEnabled(options.config),
    });
    // Silence is the signal, and it is unambiguous: a routing denial prints
    // `hook-not-routed` and a crash prints `hook-unavailable`, so an operator
    // reading stderr can still tell them apart.
    if (admission.status === "other") return;
    if (admission.status === "deny") {
      if (admission.emitDiagnostic)
        options.error.write("[memory-cortex] hook-not-routed\n");
      return;
    }

    // status === "allow": the session routes to this install, so compose the
    // runtime and run the retrieval/injection path regardless of the mining
    // switch. `admission.capture` decides only whether SessionEnd spools the
    // transcript — recall stays live when capture is off (mining disabled).
    await reconcileConfiguredLocalRestore(
      options.config,
      options.vectorExtensionPath,
      options.credentials,
    );
    configured = await composeConfiguredLocalRuntime(
      options.config,
      options.spaceKey,
      "interactive",
      options.vectorExtensionPath,
      options.credentials,
    );
    hook = new LocalClaudeHookRuntime({
      root: options.config.dataRoot,
      runtime: configured.runtime,
      captureSession: admission.capture,
      ...(options.config.transcriptRoots.length === 0
        ? {}
        : { transcriptRoots: options.config.transcriptRoots }),
    });
    const result = await hook.execute(raw);
    if (
      Buffer.byteLength(result.stdout, "utf8") <= MAX_HOOK_OUTPUT_BYTES &&
      result.stdout.length > 0
    ) {
      options.output.write(result.stdout);
    }
    if (result.diagnostics.length > 0)
      options.error.write("[memory-cortex] hook-degraded\n");
  } catch {
    options.error.write("[memory-cortex] hook-unavailable\n");
  } finally {
    try {
      hook?.close();
    } finally {
      await configured?.close().catch(() => undefined);
    }
  }
}

async function readBounded(input: Readable, maximum: number): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk as Uint8Array);
    bytes += buffer.byteLength;
    if (bytes > maximum) throw new TypeError("Local hook input is oversized");
    chunks.push(buffer);
  }
  return new TextDecoder("utf8", { fatal: true }).decode(
    Buffer.concat(chunks, bytes),
  );
}
