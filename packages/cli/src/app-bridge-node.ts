import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { Readable, Writable } from "node:stream";

import type { PersistentCredentialPort } from "@memory-cortex/adapters-os-credentials";
import {
  NATIVE_APP_PROTOCOL_VERSION,
  NativeAppBridge,
  runNativeAppStdioTransport,
  type NativeAppTransportDiagnostic,
} from "@memory-cortex/native-app-bridge";

import type { InstalledLocalRuntimeConfig } from "./local-runtime-config.js";
import {
  composeConfiguredLocalRuntime,
  reconcileConfiguredLocalRestore,
} from "./local-runtime-node.js";

const CLI_VERSION = "1.0.0";

export interface NativeAppBridgeNodeOptions {
  readonly config: InstalledLocalRuntimeConfig;
  readonly input: Readable;
  readonly output: Writable;
  readonly error: Writable;
  readonly vectorExtensionPath?: string | undefined;
  readonly credentials?: PersistentCredentialPort | undefined;
  readonly randomToken?: (() => string) | undefined;
}

/**
 * Runs the native app's private child-process control plane. All data access is
 * delegated to space-bound application services; this adapter owns only Node
 * streams, installed-runtime composition, and process-lifetime cleanup.
 */
export async function runNativeAppBridgeNode(
  options: NativeAppBridgeNodeOptions,
): Promise<void> {
  if (
    options.config.profile !== "exact-only" &&
    options.vectorExtensionPath === undefined
  ) {
    throw new TypeError(
      "The installed semantic runtime vector asset is unavailable",
    );
  }
  await reconcileConfiguredLocalRestore(
    options.config,
    options.vectorExtensionPath,
    options.credentials,
  );
  const bridge = new NativeAppBridge({
    install: {
      installId: options.config.installId,
      profile: options.config.profile,
      serverVersion: CLI_VERSION,
    },
    spaces: options.config.spaces.map(({ key, displayName }) => ({
      key,
      displayName,
    })),
    async openSpace(spaceKey) {
      const configured = await composeConfiguredLocalRuntime(
        options.config,
        spaceKey,
        "interactive",
        options.vectorExtensionPath,
        options.credentials,
      );
      return {
        runtime: configured.runtime,
        close: () => configured.close(),
      };
    },
    randomToken:
      options.randomToken ?? (() => randomBytes(32).toString("base64url")),
  });
  try {
    await runNativeAppStdioTransport(bridge, {
      input: nodeInput(options.input),
      output: {
        write: (chunk) => options.output.write(chunk),
        waitForDrain: () => once(options.output, "drain").then(() => undefined),
      },
      diagnostics: {
        report(diagnostic: NativeAppTransportDiagnostic) {
          options.error.write(`[memory-cortex] ${diagnostic.code}\n`);
        },
      },
    });
  } finally {
    await bridge.close();
  }
}

/** The installed app invokes one deliberately narrow, versioned CLI shape. */
export function parseNativeAppBridgeArguments(args: readonly string[]): {
  readonly installId: string;
} {
  const installId = args[3];
  if (
    args.length !== 4 ||
    args[0] !== "--protocol" ||
    args[1] !== String(NATIVE_APP_PROTOCOL_VERSION) ||
    args[2] !== "--install-id" ||
    installId === undefined ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(installId)
  ) {
    throw new TypeError("Invalid native app bridge invocation");
  }
  return Object.freeze({ installId });
}

async function* nodeInput(input: Readable): AsyncIterable<Uint8Array> {
  for await (const chunk of input) {
    yield typeof chunk === "string"
      ? new TextEncoder().encode(chunk)
      : Uint8Array.from(chunk as Uint8Array);
  }
}
