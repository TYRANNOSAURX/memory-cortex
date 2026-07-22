import { createHash } from "node:crypto";
import { join } from "node:path";

import { OAuthCredentialError } from "@memory-cortex/connector-sdk/oauth2";

import {
  NodeConnectorAuthStateStore,
  OsScopedSecretStore,
} from "./connector-auth-state.js";
import type { ConnectorAuthorizationPort } from "./cli-runner.js";
import type { PersistentCredentialPort } from "./cloudflare-driver.js";
import type { CliInstallConfig, ImapInstanceConfig } from "./config.js";
import { CliRuntimeError, cliError } from "./errors.js";
import {
  createOAuthManager,
  NodeOAuthCoordinator,
  NodeOAuthLoopback,
  oauthCliError,
  oauthProvider,
  StructuralBrowser,
  type BrowserPort,
  type OAuthLoopbackPort,
} from "./oauth-node.js";
import type { ChildProcessRunner } from "./os-credentials.js";
import type { SecretInput } from "./secret-input.js";

export class NodeConnectorAuthorization implements ConnectorAuthorizationPort {
  constructor(
    private readonly options: {
      readonly stateDirectory: string;
      readonly persistentCredentials: PersistentCredentialPort;
      readonly secretInput: SecretInput;
      readonly processRunner: ChildProcessRunner;
      readonly fetch: typeof globalThis.fetch;
      readonly platform?: NodeJS.Platform | undefined;
      readonly loopback?: OAuthLoopbackPort | undefined;
      readonly browser?: BrowserPort | undefined;
    },
  ) {}

  async authorize(config: CliInstallConfig): Promise<"cancelled" | "ready"> {
    if (config.connectors.length === 0) return "ready";
    if (config.connectorConfigs.length === 0)
      throw cliError("deployment-unavailable");
    const state = new NodeConnectorAuthStateStore(
      join(
        this.options.stateDirectory,
        `${config.installId}.connector-auth.json`,
      ),
    );
    const secrets = new OsScopedSecretStore(
      config.installId,
      this.options.persistentCredentials,
      state,
    );
    const coordinator = new NodeOAuthCoordinator(
      state,
      secrets,
      this.options.loopback ?? new NodeOAuthLoopback(),
      this.options.browser ??
        new StructuralBrowser(
          this.options.platform ?? process.platform,
          this.options.processRunner,
        ),
      this.options.fetch,
    );
    for (const connector of config.connectorConfigs) {
      if (connector.kind === "imap") {
        if (
          (await this.#authorizeImap(config.installId, connector)) ===
          "cancelled"
        )
          return "cancelled";
        continue;
      }
      const provider = oauthProvider(connector.kind);
      const manager = createOAuthManager({
        connectorInstanceId: connector.connectorInstanceId,
        provider,
        clientId: connector.clientId,
        state,
        secrets,
        fetch: this.options.fetch,
      });
      try {
        await manager.ensureFresh();
        continue;
      } catch (error) {
        if (!(
          error instanceof OAuthCredentialError &&
          error.code === "authentication-required"
        )) {
          throw oauthCliError(error);
        }
        // Only explicitly missing or reauthorization-required state enters PKCE.
      }
      const status = await coordinator.authorize({
        connectorInstanceId: connector.connectorInstanceId,
        provider: connector.kind,
        clientId: connector.clientId,
      });
      if (status === "cancelled") return "cancelled";
    }
    return "ready";
  }

  async #authorizeImap(
    installId: string,
    connector: ImapInstanceConfig,
  ): Promise<"cancelled" | "ready"> {
    const key = imapCredentialKey(installId, connector.connectorInstanceId);
    let existing: Uint8Array | undefined;
    const getOptional = this.options.persistentCredentials.getOptional;
    if (getOptional === undefined) {
      throw cliError("credential-unavailable");
    }
    const loaded = await Reflect.apply(
      getOptional,
      this.options.persistentCredentials,
      [key],
    );
    if (loaded !== null) {
      existing = loaded;
      try {
        parseImapCredential(existing, connector.authMode);
        return "ready";
      } catch {
        // A confirmed malformed item may be replaced through masked input.
      } finally {
        existing.fill(0);
      }
    }
    let value: Uint8Array;
    try {
      value = await this.options.secretInput.read(
        `IMAP ${connector.authMode} for ${connector.connectorInstanceId}: `,
      );
    } catch (error) {
      if (
        error instanceof CliRuntimeError &&
        error.code === "input-cancelled"
      ) {
        return "cancelled";
      }
      if (error instanceof CliRuntimeError) throw error;
      throw cliError("credential-unavailable");
    }
    try {
      const secret = new TextDecoder("utf8", { fatal: true }).decode(value);
      if (secret.length < 1 || secret.length > 64 * 1_024 || hasControl(secret))
        throw cliError("input-invalid");
      const stored = new TextEncoder().encode(
        JSON.stringify({ kind: connector.authMode, value: secret }),
      );
      try {
        await this.options.persistentCredentials.put(key, stored);
      } finally {
        stored.fill(0);
      }
      return "ready";
    } finally {
      value.fill(0);
    }
  }
}

export function imapCredentialKey(
  installId: string,
  connectorInstanceId: string,
): string {
  const digest = createHash("sha256")
    .update("memory-cortex:imap-credential:v1\0")
    .update(installId)
    .update("\0")
    .update(connectorInstanceId)
    .digest("hex");
  return `connector.imap.${digest}`;
}

export function parseImapCredential(
  bytes: Uint8Array,
  expected: ImapInstanceConfig["authMode"],
): { readonly kind: ImapInstanceConfig["authMode"]; readonly value: string } {
  const parsed = JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(bytes),
  ) as unknown;
  if (
    !record(parsed) ||
    Object.keys(parsed).sort().join(",") !== "kind,value" ||
    parsed["kind"] !== expected ||
    typeof parsed["value"] !== "string" ||
    parsed["value"].length < 1 ||
    parsed["value"].length > 64 * 1_024 ||
    hasControl(parsed["value"])
  )
    throw cliError("credential-unavailable");
  return { kind: expected, value: parsed["value"] };
}

function hasControl(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
