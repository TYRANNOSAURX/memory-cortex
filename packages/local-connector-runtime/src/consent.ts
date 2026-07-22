import { randomBytes } from "node:crypto";

import {
  assertSpaceContext,
  type JsonValue,
  type SpaceContext,
} from "@memory-cortex/contracts";
import {
  FilesystemConnectorError,
  previewFilesystemSources,
  type FilesystemSourcePreview,
} from "@memory-cortex/connectors-filesystem";

import { localFolderError } from "./errors.js";
import { canonicalJson, sha256 } from "./platform.js";
import type {
  LocalFolderApprovalToken,
  LocalFolderConfig,
  LocalFolderPreview,
} from "./types.js";

const POLICY_DEFAULTS = Object.freeze({
  maxEventsPerPage: 100,
  maxPreviewSamples: 20,
  allowInitiallyEmptyRoots: false,
  circuitBreakerMinimumFiles: 20,
  maxDeleteFraction: 0.25,
  maxRewriteFraction: 0.5,
});

export async function previewLocalFolder(
  space: SpaceContext,
  config: LocalFolderConfig,
): Promise<LocalFolderPreview> {
  assertConnectorSpace(space);
  assertNoEmbeddedConsent(config);
  let source: FilesystemSourcePreview;
  try {
    source = await previewFilesystemSources(cloneConfig(config));
  } catch (error) {
    if (
      error instanceof FilesystemConnectorError &&
      (error.code === "provider-unavailable" ||
        error.code === "response-invalid")
    )
      throw localFolderError("source-unavailable");
    throw localFolderError("configuration-invalid");
  }
  const policy = deepFreeze({
    ...source.policy,
    maxEventsPerPage:
      config.maxEventsPerPage ?? POLICY_DEFAULTS.maxEventsPerPage,
    maxPreviewSamples:
      config.maxPreviewSamples ?? POLICY_DEFAULTS.maxPreviewSamples,
    allowInitiallyEmptyRoots:
      config.allowInitiallyEmptyRoots ??
      POLICY_DEFAULTS.allowInitiallyEmptyRoots,
    circuitBreakerMinimumFiles:
      config.circuitBreakerMinimumFiles ??
      POLICY_DEFAULTS.circuitBreakerMinimumFiles,
    maxDeleteFraction:
      config.maxDeleteFraction ?? POLICY_DEFAULTS.maxDeleteFraction,
    maxRewriteFraction:
      config.maxRewriteFraction ?? POLICY_DEFAULTS.maxRewriteFraction,
  });
  const material = bindingMaterial({
    spaceId: space.spaceId,
    connectorInstanceId: config.connectorInstanceId,
    source: config.source,
    policyFingerprint: source.policyFingerprint,
    canonicalRoots: source.roots.map((root) => ({
      canonicalPath: root.canonicalPath,
      device: root.device,
    })),
    policy,
  });
  return deepFreeze({
    formatVersion: 1 as const,
    spaceId: space.spaceId,
    connectorInstanceId: config.connectorInstanceId,
    source: config.source,
    policyFingerprint: source.policyFingerprint,
    bindingDigest: digestBinding(material),
    roots: source.roots.map((root) => ({
      requestedPath: root.requestedPath,
      canonicalPath: root.canonicalPath,
      device: root.device,
      includedFiles: root.includedFiles,
      includedBytes: root.includedBytes,
      excluded: root.excluded,
      samples: root.samples,
    })),
    policy,
  });
}

export function approveLocalFolderPreview(
  preview: LocalFolderPreview,
): LocalFolderApprovalToken {
  assertValidPreview(preview);
  return deepFreeze({
    formatVersion: 1 as const,
    approved: true as const,
    approvalId: randomBytes(24).toString("hex"),
    spaceId: preview.spaceId,
    connectorInstanceId: preview.connectorInstanceId,
    source: preview.source,
    policyFingerprint: preview.policyFingerprint,
    bindingDigest: preview.bindingDigest,
  });
}

export function assertApprovalMatches(
  preview: LocalFolderPreview,
  token: LocalFolderApprovalToken,
): void {
  assertValidPreview(preview);
  if (
    !isRecord(token) ||
    token.formatVersion !== 1 ||
    token.approved !== true ||
    !/^[a-f0-9]{48}$/u.test(token.approvalId) ||
    token.spaceId !== preview.spaceId ||
    token.connectorInstanceId !== preview.connectorInstanceId ||
    token.source !== preview.source ||
    token.policyFingerprint !== preview.policyFingerprint ||
    token.bindingDigest !== preview.bindingDigest
  ) {
    throw localFolderError("consent-drift");
  }
}

export function cloneConfig(config: LocalFolderConfig): LocalFolderConfig {
  assertNoEmbeddedConsent(config);
  try {
    return deepFreeze(structuredClone(config));
  } catch {
    throw localFolderError("configuration-invalid");
  }
}

function assertConnectorSpace(space: SpaceContext): void {
  try {
    assertSpaceContext(space);
  } catch {
    throw localFolderError("configuration-invalid");
  }
  if (
    space.authority !== "connector" ||
    !space.capabilities.has("source:read") ||
    !space.capabilities.has("source:manage")
  ) {
    throw localFolderError("configuration-invalid");
  }
}

function assertNoEmbeddedConsent(config: LocalFolderConfig): void {
  if (!isRecord(config) || Object.hasOwn(config, "consent")) {
    throw localFolderError("configuration-invalid");
  }
}

function assertValidPreview(preview: LocalFolderPreview): void {
  if (
    !isRecord(preview) ||
    preview.formatVersion !== 1 ||
    !preview.spaceId ||
    !preview.connectorInstanceId ||
    !preview.source ||
    !/^[a-f0-9]{64}$/u.test(preview.policyFingerprint) ||
    !/^[a-f0-9]{64}$/u.test(preview.bindingDigest) ||
    !Array.isArray(preview.roots) ||
    preview.roots.length === 0 ||
    !isRecord(preview.policy)
  ) {
    throw localFolderError("consent-required");
  }
  try {
    const material = bindingMaterial({
      spaceId: preview.spaceId,
      connectorInstanceId: preview.connectorInstanceId,
      source: preview.source,
      policyFingerprint: preview.policyFingerprint,
      canonicalRoots: preview.roots.map((root) => ({
        canonicalPath: root.canonicalPath,
        device: root.device,
      })),
      policy: preview.policy,
    });
    if (digestBinding(material) !== preview.bindingDigest) {
      throw localFolderError("consent-drift");
    }
  } catch (error) {
    if (error instanceof Error && error.name === "LocalFolderRuntimeError") {
      throw error;
    }
    throw localFolderError("consent-required");
  }
}

function bindingMaterial(input: {
  readonly spaceId: string;
  readonly connectorInstanceId: string;
  readonly source: string;
  readonly policyFingerprint: string;
  readonly canonicalRoots: readonly {
    readonly canonicalPath: string;
    readonly device: string;
  }[];
  readonly policy: LocalFolderPreview["policy"];
}): JsonValue {
  return {
    formatVersion: 1,
    kind: "memory-cortex-local-folder-consent",
    spaceId: input.spaceId,
    connectorInstanceId: input.connectorInstanceId,
    source: input.source,
    policyFingerprint: input.policyFingerprint,
    canonicalRoots: [...input.canonicalRoots],
    policy: { ...input.policy },
  } as JsonValue;
}

function digestBinding(value: JsonValue): string {
  return sha256(canonicalJson(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
