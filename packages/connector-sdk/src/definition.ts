import {
  type ConnectorAuthorContext,
  type ConnectorCreateInput,
  type ConnectorDefinition,
  type ConnectorJsonObject,
  ConnectorJsonValueSchema,
  type ConnectorManifest,
  type SourceConnector,
} from "./contract.js";
import {
  ConnectorCompatibilityError,
  validateConnectorManifest,
} from "./compatibility.js";
import { registerConnectorInstance } from "./instance-provenance.js";

const SETTINGS_MAX_CHARACTERS = 4_000_000;
const SETTINGS_MAX_NODES = 100_000;
const SETTINGS_MAX_DEPTH = 24;

export function defineConnector<Settings extends ConnectorJsonObject>(
  definition: ConnectorDefinition<Settings>,
): ConnectorDefinition<Settings> {
  let manifestValue: unknown;
  let parseSettings: ConnectorDefinition<Settings>["parseSettings"];
  let create: ConnectorDefinition<Settings>["create"];
  try {
    if (typeof definition !== "object" || definition === null) {
      throw new ConnectorCompatibilityError("manifest-invalid");
    }
    manifestValue = definition.manifest;
    parseSettings = definition.parseSettings;
    create = definition.create;
  } catch {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  const manifest = validateConnectorManifest(manifestValue);
  if (typeof parseSettings !== "function" || typeof create !== "function") {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  return Object.freeze({
    manifest,
    parseSettings: (settings: ConnectorJsonObject): Settings =>
      Reflect.apply(parseSettings, definition, [settings]),
    create: (input: ConnectorCreateInput<Settings>): SourceConnector =>
      Reflect.apply(create, definition, [input]),
  });
}

export function createConnectorInstance<Settings extends ConnectorJsonObject>(
  definition: ConnectorDefinition<Settings>,
  input: {
    readonly instanceId: string;
    readonly settings: ConnectorJsonObject;
    readonly context: ConnectorAuthorContext;
  },
): SourceConnector {
  const checked = defineConnector(definition);
  let instanceIdValue: unknown;
  let settingsValue: unknown;
  let context: ConnectorAuthorContext;
  try {
    if (typeof input !== "object" || input === null) {
      throw new ConnectorCompatibilityError("manifest-invalid");
    }
    instanceIdValue = input.instanceId;
    settingsValue = input.settings;
    context = input.context;
  } catch {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  const instanceId = requireInstanceId(instanceIdValue);
  const rawSettings = snapshotSettings(settingsValue);
  if (!rawSettings.accepted) {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  let parsedJson: ReturnType<typeof ConnectorJsonValueSchema.safeParse>;
  try {
    parsedJson = ConnectorJsonValueSchema.safeParse(rawSettings.value);
  } catch {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  if (!parsedJson.success || !isJsonObject(parsedJson.data)) {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  let settings: Settings;
  try {
    settings = checked.parseSettings(parsedJson.data);
  } catch {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  const parsedSnapshot = snapshotSettings(settings);
  if (!parsedSnapshot.accepted) {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  let parsedSettings: ReturnType<typeof ConnectorJsonValueSchema.safeParse>;
  try {
    parsedSettings = ConnectorJsonValueSchema.safeParse(parsedSnapshot.value);
  } catch {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  if (!parsedSettings.success || !isJsonObject(parsedSettings.data)) {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  settings = deepFreeze(parsedSettings.data as Settings);
  let connector: SourceConnector;
  const createInput: ConnectorCreateInput<Settings> = {
    instanceId,
    settings,
    context,
  };
  try {
    connector = checked.create(createInput);
  } catch (error) {
    if (error instanceof ConnectorCompatibilityError) throw error;
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  let connectorType: unknown;
  let returnedInstanceId: unknown;
  let instanceManifest: ConnectorManifest;
  let authenticate: SourceConnector["authenticate"];
  let poll: SourceConnector["poll"];
  try {
    if (typeof connector !== "object" || connector === null) {
      throw new ConnectorCompatibilityError("manifest-invalid");
    }
    connectorType = connector.connectorType;
    returnedInstanceId = connector.instanceId;
    instanceManifest = validateConnectorManifest(connector.manifest);
    authenticate = connector.authenticate;
    poll = connector.poll;
  } catch {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  if (
    connectorType !== checked.manifest.connectorType ||
    returnedInstanceId !== instanceId ||
    canonicalJson(instanceManifest) !== canonicalJson(checked.manifest) ||
    typeof authenticate !== "function" ||
    typeof poll !== "function"
  ) {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  const facade = Object.freeze({
    connectorType: checked.manifest.connectorType,
    instanceId,
    manifest: checked.manifest,
    authenticate: (
      operationContext: Parameters<SourceConnector["authenticate"]>[0],
    ) => Reflect.apply(authenticate, connector, [operationContext]),
    poll: (
      cursor: Parameters<SourceConnector["poll"]>[0],
      operationContext: Parameters<SourceConnector["poll"]>[1],
    ) => Reflect.apply(poll, connector, [cursor, operationContext]),
  });
  registerConnectorInstance(facade, connector, authenticate, poll);
  return facade;
}

function requireInstanceId(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u.test(value)
  ) {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  return value;
}

function isJsonObject(value: unknown): value is ConnectorJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function snapshotSettings(
  value: unknown,
):
  | { readonly accepted: true; readonly value: unknown }
  | { readonly accepted: false } {
  const root: { value?: unknown } = {};
  const pending: {
    readonly value: unknown;
    readonly depth: number;
    readonly assign: (value: unknown) => void;
  }[] = [
    {
      value,
      depth: 0,
      assign: (snapshot) => {
        root.value = snapshot;
      },
    },
  ];
  const visited = new WeakSet<object>();
  let characters = 0;
  let nodes = 0;
  try {
    while (pending.length > 0) {
      const current = pending.pop();
      if (current === undefined) break;
      nodes += 1;
      if (nodes > SETTINGS_MAX_NODES || current.depth > SETTINGS_MAX_DEPTH) {
        return { accepted: false };
      }
      if (typeof current.value === "string") {
        characters += current.value.length;
        if (characters > SETTINGS_MAX_CHARACTERS) {
          return { accepted: false };
        }
        current.assign(current.value);
      } else if (Array.isArray(current.value)) {
        if (visited.has(current.value)) return { accepted: false };
        visited.add(current.value);
        const length = current.value.length;
        if (
          !Number.isSafeInteger(length) ||
          length < 0 ||
          length > SETTINGS_MAX_NODES - nodes - pending.length
        ) {
          return { accepted: false };
        }
        const snapshot: unknown[] = new Array(length);
        current.assign(snapshot);
        for (let index = length - 1; index >= 0; index -= 1) {
          const nested = current.value[index];
          pending.push({
            value: nested,
            depth: current.depth + 1,
            assign: (item) => {
              snapshot[index] = item;
            },
          });
        }
      } else if (current.value !== null && typeof current.value === "object") {
        if (visited.has(current.value)) return { accepted: false };
        visited.add(current.value);
        const prototype = Object.getPrototypeOf(current.value);
        if (prototype !== Object.prototype && prototype !== null) {
          return { accepted: false };
        }
        const snapshot: Record<string, unknown> = Object.create(null);
        current.assign(snapshot);
        const keys = Object.keys(current.value);
        if (keys.length > SETTINGS_MAX_NODES - nodes - pending.length) {
          return { accepted: false };
        }
        for (let index = keys.length - 1; index >= 0; index -= 1) {
          const key = keys[index];
          if (key === undefined) continue;
          characters += key.length;
          if (characters > SETTINGS_MAX_CHARACTERS) {
            return { accepted: false };
          }
          const nested = (current.value as Readonly<Record<string, unknown>>)[
            key
          ];
          pending.push({
            value: nested,
            depth: current.depth + 1,
            assign: (item) => {
              snapshot[key] = item;
            },
          });
        }
      } else {
        current.assign(current.value);
      }
    }
  } catch {
    return { accepted: false };
  }
  return { accepted: true, value: root.value };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Readonly<Record<string, unknown>>;
  return `{${Object.keys(record)
    .sort()
    .map(
      (key) => `${JSON.stringify(key)}:${canonicalJson(record[key] ?? null)}`,
    )
    .join(",")}}`;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
