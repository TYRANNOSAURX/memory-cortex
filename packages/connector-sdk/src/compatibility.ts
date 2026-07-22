import { ConnectorManifestSchema, type ConnectorManifest } from "./contract.js";

export const CONNECTOR_SDK_VERSION = "1.0.0";
export const CONNECTOR_MANIFEST_VERSION = 1;
export const CONNECTOR_SDK_SUPPORTED_RANGE = ">=1.0.0 <2.0.0";

export type ConnectorCompatibilityErrorCode =
  | "manifest-invalid"
  | "manifest-version-unsupported"
  | "sdk-version-incompatible";

const COMPATIBILITY_MESSAGES: Readonly<
  Record<ConnectorCompatibilityErrorCode, string>
> = {
  "manifest-invalid": "Connector manifest is invalid",
  "manifest-version-unsupported": "Connector manifest version is not supported",
  "sdk-version-incompatible": "Connector SDK version is not compatible",
};

export class ConnectorCompatibilityError extends Error {
  readonly hostSdkVersion = CONNECTOR_SDK_VERSION;
  readonly supportedSdkRange = CONNECTOR_SDK_SUPPORTED_RANGE;

  constructor(
    readonly code: ConnectorCompatibilityErrorCode,
    readonly connectorMinimum?: string,
    readonly connectorMaximumExclusive?: string,
  ) {
    super(COMPATIBILITY_MESSAGES[code]);
    this.name = "ConnectorCompatibilityError";
    Object.freeze(this);
  }
}

const SAFE_CONNECTOR_TYPE = /^[a-z][a-z0-9.-]{1,127}$/u;
const SEMANTIC_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;
const MAX_MANIFEST_CHARACTERS = 1_000_000;
const MAX_MANIFEST_NODES = 25_000;
const MAX_MANIFEST_DEPTH = 32;

export function validateConnectorManifest(value: unknown): ConnectorManifest {
  const snapshot = snapshotManifest(value);
  if (snapshot === null) {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  const manifestVersion = readManifestVersion(snapshot);
  if (
    manifestVersion !== undefined &&
    manifestVersion !== CONNECTOR_MANIFEST_VERSION
  ) {
    throw new ConnectorCompatibilityError("manifest-version-unsupported");
  }
  let parsed: ReturnType<typeof ConnectorManifestSchema.safeParse>;
  try {
    parsed = ConnectorManifestSchema.safeParse(snapshot);
  } catch {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  if (!parsed.success) {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  const manifest = parsed.data;
  if (
    !SAFE_CONNECTOR_TYPE.test(manifest.connectorType) ||
    !allUnique(manifest.capabilities) ||
    !allUnique(manifest.sourceKinds) ||
    manifest.configuration.jsonSchema["type"] !== "object"
  ) {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  const minimum = parseVersion(manifest.sdkCompatibility.minimum);
  const maximum = parseVersion(manifest.sdkCompatibility.maximumExclusive);
  const host = parseVersion(CONNECTOR_SDK_VERSION);
  if (
    minimum === null ||
    maximum === null ||
    host === null ||
    compareVersions(minimum, maximum) >= 0
  ) {
    throw new ConnectorCompatibilityError("manifest-invalid");
  }
  if (
    compareVersions(host, minimum) < 0 ||
    compareVersions(host, maximum) >= 0
  ) {
    throw new ConnectorCompatibilityError(
      "sdk-version-incompatible",
      manifest.sdkCompatibility.minimum,
      manifest.sdkCompatibility.maximumExclusive,
    );
  }
  return deepFreeze(manifest);
}

function readManifestVersion(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  try {
    const candidate = (value as Readonly<Record<string, unknown>>)[
      "manifestVersion"
    ];
    return typeof candidate === "number" ? candidate : undefined;
  } catch {
    return undefined;
  }
}

interface Version {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

function parseVersion(value: string): Version | null {
  const match = SEMANTIC_VERSION.exec(value);
  if (match === null) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  return { major, minor, patch };
}

function compareVersions(left: Version, right: Version): number {
  return (
    left.major - right.major ||
    left.minor - right.minor ||
    left.patch - right.patch
  );
}

function allUnique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

function snapshotManifest(value: unknown): unknown | null {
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
      if (nodes > MAX_MANIFEST_NODES || current.depth > MAX_MANIFEST_DEPTH) {
        return null;
      }
      if (typeof current.value === "string") {
        characters += current.value.length;
        if (characters > MAX_MANIFEST_CHARACTERS) return null;
        current.assign(current.value);
      } else if (Array.isArray(current.value)) {
        const length = current.value.length;
        if (
          visited.has(current.value) ||
          !Number.isSafeInteger(length) ||
          length < 0 ||
          length > MAX_MANIFEST_NODES - nodes - pending.length
        ) {
          return null;
        }
        visited.add(current.value);
        const snapshot: unknown[] = new Array(length);
        current.assign(snapshot);
        for (let index = length - 1; index >= 0; index -= 1) {
          pending.push({
            value: current.value[index],
            depth: current.depth + 1,
            assign: (item) => {
              snapshot[index] = item;
            },
          });
        }
      } else if (current.value !== null && typeof current.value === "object") {
        if (visited.has(current.value)) return null;
        visited.add(current.value);
        const prototype = Object.getPrototypeOf(current.value);
        if (prototype !== Object.prototype && prototype !== null) return null;
        const snapshot: Record<string, unknown> = Object.create(null);
        current.assign(snapshot);
        const keys = Object.keys(current.value);
        if (keys.length > MAX_MANIFEST_NODES - nodes - pending.length) {
          return null;
        }
        for (let index = keys.length - 1; index >= 0; index -= 1) {
          const key = keys[index];
          if (key === undefined) continue;
          characters += key.length;
          if (characters > MAX_MANIFEST_CHARACTERS) return null;
          pending.push({
            value: (current.value as Readonly<Record<string, unknown>>)[key],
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
    return null;
  }
  return root.value;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  const pending: object[] = [value];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || visited.has(current)) continue;
    visited.add(current);
    for (const nested of Object.values(current)) {
      if (nested !== null && typeof nested === "object") pending.push(nested);
    }
    Object.freeze(current);
  }
  return value;
}
