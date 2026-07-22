import type { JsonValue, SpaceContext } from "@memory-cortex/contracts";
import type { FilesystemChangeProposal } from "@memory-cortex/connectors-filesystem";

import { localFolderError } from "./errors.js";
import { canonicalJson, sha256 } from "./platform.js";
import type {
  LocalFolderApprovalToken,
  LocalFolderChangeProposal,
  LocalFolderConfig,
} from "./types.js";

export function bindFolderChange(
  space: SpaceContext,
  config: LocalFolderConfig,
  approval: LocalFolderApprovalToken,
  source: FilesystemChangeProposal,
  approvalState: "pending" | "approved" = "pending",
): LocalFolderChangeProposal {
  if (
    source.connectorInstanceId !== config.connectorInstanceId ||
    source.policyFingerprint !== approval.policyFingerprint ||
    approval.spaceId !== space.spaceId ||
    approval.connectorInstanceId !== config.connectorInstanceId ||
    approval.source !== config.source
  ) {
    throw localFolderError("consent-drift");
  }
  const proposal = {
    formatVersion: 1 as const,
    spaceId: space.spaceId,
    connectorInstanceId: config.connectorInstanceId,
    source: config.source,
    bindingDigest: approval.bindingDigest,
    policyFingerprint: source.policyFingerprint,
    baselineSequence: source.baselineSequence,
    targetSnapshotDigest: source.targetSnapshotDigest,
    connectorProposalDigest: source.proposalDigest,
    approvalDigest: "",
    approvalState,
    reasons: source.reasons,
    counts: source.counts,
    roots: source.roots,
    ...(source.pathSamples === undefined
      ? {}
      : { pathSamples: source.pathSamples }),
  };
  return deepFreeze({
    ...proposal,
    approvalDigest: approvalDigest(proposal),
  });
}

export function persistedFolderChange(
  proposal: LocalFolderChangeProposal,
): LocalFolderChangeProposal {
  return deepFreeze({
    formatVersion: proposal.formatVersion,
    spaceId: proposal.spaceId,
    connectorInstanceId: proposal.connectorInstanceId,
    source: proposal.source,
    bindingDigest: proposal.bindingDigest,
    policyFingerprint: proposal.policyFingerprint,
    baselineSequence: proposal.baselineSequence,
    targetSnapshotDigest: proposal.targetSnapshotDigest,
    connectorProposalDigest: proposal.connectorProposalDigest,
    approvalDigest: proposal.approvalDigest,
    approvalState: proposal.approvalState,
    reasons: proposal.reasons,
    counts: proposal.counts,
    roots: proposal.roots,
  });
}

export function withApprovalState(
  proposal: LocalFolderChangeProposal,
  approvalState: "pending" | "approved",
): LocalFolderChangeProposal {
  return deepFreeze({ ...proposal, approvalState });
}

export function parseFolderChange(value: unknown): LocalFolderChangeProposal {
  if (!isRecord(value)) throw localFolderError("configuration-invalid");
  const parsed = value as unknown as LocalFolderChangeProposal;
  if (
    parsed.formatVersion !== 1 ||
    typeof parsed.spaceId !== "string" ||
    parsed.spaceId.length === 0 ||
    typeof parsed.connectorInstanceId !== "string" ||
    parsed.connectorInstanceId.length === 0 ||
    typeof parsed.source !== "string" ||
    parsed.source.length === 0 ||
    !digest(parsed.bindingDigest) ||
    !digest(parsed.policyFingerprint) ||
    (parsed.baselineSequence !== null &&
      (!Number.isSafeInteger(parsed.baselineSequence) ||
        parsed.baselineSequence < 0)) ||
    !digest(parsed.targetSnapshotDigest) ||
    !digest(parsed.connectorProposalDigest) ||
    !digest(parsed.approvalDigest) ||
    (parsed.approvalState !== "pending" &&
      parsed.approvalState !== "approved") ||
    !Array.isArray(parsed.reasons) ||
    !isRecord(parsed.counts) ||
    !Array.isArray(parsed.roots) ||
    parsed.pathSamples !== undefined
  ) {
    throw localFolderError("configuration-invalid");
  }
  try {
    if (approvalDigest(parsed) !== parsed.approvalDigest) {
      throw localFolderError("configuration-invalid");
    }
  } catch {
    throw localFolderError("configuration-invalid");
  }
  return deepFreeze(structuredClone(parsed));
}

function approvalDigest(
  proposal:
    | Omit<LocalFolderChangeProposal, "approvalDigest">
    | LocalFolderChangeProposal,
): string {
  const material: JsonValue = {
    formatVersion: 1,
    kind: "memory-cortex-local-folder-change-approval",
    spaceId: proposal.spaceId,
    connectorInstanceId: proposal.connectorInstanceId,
    source: proposal.source,
    bindingDigest: proposal.bindingDigest,
    policyFingerprint: proposal.policyFingerprint,
    baselineSequence: proposal.baselineSequence,
    targetSnapshotDigest: proposal.targetSnapshotDigest,
    connectorProposalDigest: proposal.connectorProposalDigest,
    reasons: [...proposal.reasons],
    counts: { ...proposal.counts },
    roots: proposal.roots.map((root) => ({
      rootIndex: root.rootIndex,
      beforeFiles: root.beforeFiles,
      afterFiles: root.afterFiles,
      addedFiles: root.addedFiles,
      deletedFiles: root.deletedFiles,
      rewrittenFiles: root.rewrittenFiles,
      renamedFiles: root.renamedFiles,
      deleteFraction: root.deleteFraction,
      rewriteFraction: root.rewriteFraction,
      reasons: [...root.reasons],
    })),
  };
  return sha256(canonicalJson(material));
}

function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
