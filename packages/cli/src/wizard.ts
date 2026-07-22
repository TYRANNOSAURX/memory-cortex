import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";

import { cliError } from "./errors.js";
import {
  parseCliInstallConfig,
  rejectEmbeddedCredential,
  writeCliInstallConfig,
  type CliInstallConfig,
  type ConnectorInstanceConfig,
} from "./config.js";

const STATE_FILE = "init-wizard.json";
const MAX_STATE_BYTES = 64 * 1_024;

export interface WizardPrompt {
  ask(label: string, defaultValue?: string): Promise<string>;
  close?(): void;
}

export class NodeTtyWizardPrompt implements WizardPrompt {
  readonly #interface: Interface;

  constructor(input: Readable, output: Writable) {
    if (
      !(input as Readable & { isTTY?: boolean }).isTTY ||
      !(output as Writable & { isTTY?: boolean }).isTTY
    )
      throw cliError("input-invalid");
    this.#interface = createInterface({ input, output, terminal: true });
  }

  async ask(label: string, defaultValue?: string): Promise<string> {
    try {
      const suffix = defaultValue === undefined ? "" : ` [${defaultValue}]`;
      const answer = (
        await this.#interface.question(`${label}${suffix}: `)
      ).trim();
      return answer.length === 0 && defaultValue !== undefined
        ? defaultValue
        : answer;
    } catch {
      throw cliError("input-cancelled");
    }
  }

  close(): void {
    this.#interface.close();
  }
}

interface WizardState {
  readonly format: "memory-cortex/init-wizard";
  readonly version: 1;
  readonly answers: Readonly<Record<string, string>>;
}

export interface InitWizardResult {
  readonly config: CliInstallConfig;
  readonly configPath: string;
  readonly apply: boolean;
}

export async function runInitWizard(options: {
  readonly stateDirectory: string;
  readonly prompt: WizardPrompt;
}): Promise<InitWizardResult> {
  const statePath = join(options.stateDirectory, STATE_FILE);
  let state = (await readWizardState(statePath)) ?? emptyState();
  const answer = async (
    key: string,
    label: string,
    validate: (value: string) => boolean,
    defaultValue?: string,
  ): Promise<string> => {
    const prior = state.answers[key];
    if (prior !== undefined) return prior;
    const value = await options.prompt.ask(label, defaultValue);
    if (!validate(value)) throw cliError("input-invalid");
    state = {
      ...state,
      answers: Object.freeze({ ...state.answers, [key]: value }),
    };
    await writeWizardState(statePath, state);
    return value;
  };

  try {
    const installId = await answer(
      "installId",
      "Installation ID",
      safeId,
      "memory-cortex",
    );
    const profile = await answer(
      "profile",
      "Profile (cloud-native, codex-hybrid, exact-only)",
      (value) =>
        value === "cloud-native" ||
        value === "codex-hybrid" ||
        value === "exact-only",
      "cloud-native",
    );
    const spaces = splitList(
      await answer(
        "spaces",
        "Space display names (comma separated)",
        list,
        "Personal",
      ),
    );
    const clients = splitList(
      await answer(
        "clients",
        "Clients (codex, claude-code; generic-mcp prints manual registration; comma separated)",
        (value) =>
          enumList(value, ["codex", "claude-code", "generic-mcp"], false),
        "codex,claude-code",
      ),
    );
    const connectors = splitList(
      await answer(
        "connectors",
        "Connectors (gmail, microsoft-graph, imap; comma separated or none)",
        (value) =>
          value === "none" ||
          enumList(value, ["gmail", "microsoft-graph", "imap"], true),
        "none",
      ),
    ).filter((value) => value !== "none");
    const accountId = await answer(
      "accountId",
      "Cloudflare account ID",
      (value) => /^[a-f0-9]{32}$/.test(value),
    );
    const accessDomain = await answer(
      "accessDomain",
      "Cloudflare Access hostname",
      hostname,
    );
    const accessIssuer = await answer(
      "accessIssuer",
      "Cloudflare Access issuer URL",
      cloudflareAccessIssuer,
    );
    const endpoint = await answer(
      "endpoint",
      "Memory Cortex MCP endpoint",
      (value) => exactHttps(value) && value === `https://${accessDomain}/mcp`,
      `https://${accessDomain}/mcp`,
    );
    const resourcePrefix = await answer(
      "resourcePrefix",
      "Cloudflare resource prefix",
      (value) => /^[a-z][a-z0-9-]{2,39}$/.test(value),
      "memory-cortex",
    );
    const semantic = profile !== "exact-only";
    const embeddingModel = semantic
      ? await answer(
          "embeddingModel",
          "Workers AI embedding model",
          model,
          "@cf/baai/bge-m3",
        )
      : undefined;
    const vectorDimensions = semantic
      ? Number(
          await answer(
            "vectorDimensions",
            "Embedding dimensions",
            (value) => {
              const parsed = Number(value);
              return (
                Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 1_536
              );
            },
            "1024",
          ),
        )
      : undefined;
    const extractionModel = semantic
      ? await answer(
          "extractionModel",
          profile === "cloud-native"
            ? "Workers AI extraction model"
            : "Local Codex extraction model",
          model,
          profile === "cloud-native"
            ? "@cf/meta/llama-3.2-3b-instruct"
            : "gpt-5.4-mini",
        )
      : undefined;
    const connectorConfigs: ConnectorInstanceConfig[] = [];
    for (const kind of connectors) {
      const spaceKey = await answer(
        `${kind}.spaceKey`,
        `${kind} space key (${spaces.map((_name, index) => `space-${index + 1}`).join(", ")})`,
        (value) =>
          /^space-[1-9][0-9]*$/.test(value) &&
          Number(value.slice("space-".length)) <= spaces.length,
        "space-1",
      );
      if (kind === "gmail") {
        connectorConfigs.push({
          kind,
          connectorInstanceId: "gmail-1",
          spaceKey,
          source: "gmail",
          clientId: await answer(
            "gmail.clientId",
            "Google OAuth public client ID",
            visible,
          ),
          userId: await answer("gmail.userId", "Gmail user ID", visible, "me"),
          labelId: await answer(
            "gmail.labelId",
            "Gmail label ID",
            visible,
            "INBOX",
          ),
        });
      } else if (kind === "microsoft-graph") {
        connectorConfigs.push({
          kind,
          connectorInstanceId: "microsoft-graph-1",
          spaceKey,
          source: "microsoft-graph",
          clientId: await answer(
            "microsoft-graph.clientId",
            "Microsoft OAuth public client ID",
            visible,
          ),
          mailbox: "me",
          folderId: await answer(
            "microsoft-graph.folderId",
            "Microsoft Graph folder ID",
            visible,
            "inbox",
          ),
        });
      } else if (kind === "imap") {
        connectorConfigs.push({
          kind,
          connectorInstanceId: "imap-1",
          spaceKey,
          source: "imap",
          host: await answer("imap.host", "IMAP hostname", hostname),
          port: Number(
            await answer(
              "imap.port",
              "IMAP TLS port",
              (value) => {
                const parsed = Number(value);
                return (
                  Number.isSafeInteger(parsed) &&
                  parsed >= 1 &&
                  parsed <= 65_535
                );
              },
              "993",
            ),
          ),
          account: await answer("imap.account", "IMAP account", visible),
          folders: splitList(
            await answer(
              "imap.folders",
              "IMAP folders (comma separated)",
              list,
              "INBOX",
            ),
          ),
          authMode: (await answer(
            "imap.authMode",
            "IMAP auth mode (app-password, password, oauth2)",
            (value) =>
              value === "app-password" ||
              value === "password" ||
              value === "oauth2",
            "app-password",
          )) as "app-password" | "oauth2" | "password",
        });
      }
    }
    const apply =
      (await answer(
        "apply",
        "Apply the generated plan now (yes or no)",
        (value) => value === "yes" || value === "no",
        "yes",
      )) === "yes";
    const raw = {
      format: "memory-cortex/cli-config",
      version: 1,
      installId,
      profile,
      spaceDisplayNames: spaces,
      connectors,
      clients,
      connectorConfigs,
      cloud: {
        accountId,
        accessDomain,
        accessIssuer,
        endpoint,
        resourcePrefix,
        ...(semantic
          ? { embeddingModel, vectorDimensions, extractionModel }
          : {}),
      },
    };
    const config = parseCliInstallConfig(raw);
    const configPath = join(options.stateDirectory, `${installId}.config.json`);
    await writeCliInstallConfig(configPath, config);
    await rm(statePath, { force: true });
    return { config, configPath, apply };
  } finally {
    options.prompt.close?.();
  }
}

function emptyState(): WizardState {
  return Object.freeze({
    format: "memory-cortex/init-wizard",
    version: 1,
    answers: Object.freeze({}),
  });
}

async function readWizardState(path: string): Promise<WizardState | null> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      (metadata.mode & 0o777) !== 0o600 ||
      metadata.size > MAX_STATE_BYTES
    )
      throw cliError("state-permissions");
    const bytes = Buffer.alloc(metadata.size + 1);
    const read = await handle.read(bytes, 0, bytes.byteLength, 0);
    if (read.bytesRead !== metadata.size) throw cliError("state-invalid");
    return parseWizardState(
      JSON.parse(bytes.subarray(0, read.bytesRead).toString("utf8")),
    );
  } catch (error) {
    if (nodeError(error, "ENOENT")) return null;
    if (error instanceof Error && error.name === "CliRuntimeError") throw error;
    throw cliError("state-invalid");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function parseWizardState(value: unknown): WizardState {
  if (
    !record(value) ||
    value["format"] !== "memory-cortex/init-wizard" ||
    value["version"] !== 1 ||
    !record(value["answers"]) ||
    Object.keys(value).length !== 3 ||
    Object.entries(value["answers"]).some(
      ([key, answer]) =>
        !/^[a-z][A-Za-z0-9.-]{0,63}$/.test(key) ||
        typeof answer !== "string" ||
        answer.length > 4_096 ||
        hasControl(answer),
    )
  )
    throw cliError("state-invalid");
  rejectEmbeddedCredential(value["answers"]);
  return value as unknown as WizardState;
}

async function writeWizardState(
  path: string,
  state: WizardState,
): Promise<void> {
  rejectEmbeddedCredential(state.answers);
  const serialized = `${JSON.stringify(state, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_STATE_BYTES)
    throw cliError("state-invalid");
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
      0o600,
    );
    await handle.writeFile(serialized, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
  } catch {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw cliError("state-write-failed", true);
  }
}

function splitList(value: string): string[] {
  return value.split(",").map((item) => item.trim());
}
function list(value: string): boolean {
  const values = splitList(value);
  return (
    values.length >= 1 &&
    values.length <= 32 &&
    values.every(
      (item) => item.length > 0 && item.length <= 128 && !hasControl(item),
    )
  );
}
function enumList(
  value: string,
  allowed: readonly string[],
  optional: boolean,
): boolean {
  if (optional && value === "none") return true;
  const values = splitList(value);
  return (
    values.length > 0 &&
    new Set(values).size === values.length &&
    values.every((item) => allowed.includes(item))
  );
}
function safeId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}
function hostname(value: string): boolean {
  return (
    value.length <= 253 &&
    value.split(".").length >= 2 &&
    value
      .split(".")
      .every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
  );
}
function exactHttps(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.hash === "" &&
      url.toString() === value
    );
  } catch {
    return false;
  }
}
function cloudflareAccessIssuer(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      exactHttps(value) &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hostname.endsWith(".cloudflareaccess.com")
    );
  } catch {
    return false;
  }
}
function model(value: string): boolean {
  return (
    value.length >= 3 &&
    value.length <= 255 &&
    /^[A-Za-z0-9@/._:-]+$/.test(value)
  );
}
function visible(value: string): boolean {
  return value.length >= 1 && value.length <= 512 && !hasControl(value);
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
function nodeError(value: unknown, code: string): boolean {
  return value instanceof Error && "code" in value && value.code === code;
}
