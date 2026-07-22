import { once } from "node:events";
import type { Readable, Writable } from "node:stream";

import {
  RemoteStreamableHttpClient,
  runRemoteStdioProxy,
  type SecretCredentialHeaderProvider,
  type TransportDiagnostic,
} from "@memory-cortex/mcp";

import type { PersistentCredentialPort } from "./cloudflare-driver.js";
import { runtimeSpace, type InstalledRuntimeConfig } from "./runtime-config.js";

export async function runNodeMcpProxy(options: {
  readonly config: InstalledRuntimeConfig;
  readonly spaceKey: string;
  readonly credentials: PersistentCredentialPort;
  readonly input: Readable;
  readonly output: Writable;
  readonly error: Writable;
  readonly fetch: typeof globalThis.fetch;
}): Promise<void> {
  const space = runtimeSpace(options.config, options.spaceKey);
  const credentialProvider: SecretCredentialHeaderProvider = {
    authorize: async (headers) => {
      const bytes = await options.credentials.get(
        space.credentialKeys.interactive,
      );
      try {
        const parsed = parseAccessCredential(bytes);
        headers.set("CF-Access-Client-ID", parsed.clientId);
        headers.set("CF-Access-Client-Secret", parsed.clientSecret);
      } finally {
        bytes.fill(0);
      }
    },
  };
  const diagnostics = {
    report(diagnostic: TransportDiagnostic) {
      options.error.write(`[memory-cortex] ${diagnostic.code}\n`);
    },
  };
  const client = new RemoteStreamableHttpClient({
    endpoint: options.config.endpoint,
    fetch: options.fetch,
    credentials: credentialProvider,
    diagnostics,
  });
  await runRemoteStdioProxy(client, {
    input: nodeInput(options.input),
    output: {
      write(chunk) {
        return options.output.write(chunk);
      },
      async waitForDrain() {
        await once(options.output, "drain");
      },
    },
    diagnostics,
  });
}

function parseAccessCredential(bytes: Uint8Array): {
  readonly clientId: string;
  readonly clientSecret: string;
} {
  const value = JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(bytes),
  ) as unknown;
  if (
    !record(value) ||
    Object.keys(value).sort().join(",") !== "clientId,clientSecret" ||
    !safeSecret(value["clientId"]) ||
    !safeSecret(value["clientSecret"])
  )
    throw new TypeError("Credential is invalid");
  return { clientId: value["clientId"], clientSecret: value["clientSecret"] };
}

async function* nodeInput(input: Readable): AsyncIterable<Uint8Array> {
  for await (const chunk of input)
    yield typeof chunk === "string"
      ? new TextEncoder().encode(chunk)
      : Uint8Array.from(chunk as Uint8Array);
}
function safeSecret(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 8 &&
    value.length <= 4096 &&
    ![...value].some((character) => character.charCodeAt(0) <= 31)
  );
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
