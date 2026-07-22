import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, rm, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";

import type {
  Authority,
  FactRecord,
  LedgerCommandResult,
} from "@memory-cortex/contracts";
import {
  AssertFactRequestSchema,
  ProvenanceSchema,
  TimestampSchema,
  type AssertFactRequest,
  type Provenance,
} from "@memory-cortex/contracts";

import { ensurePrivateStateDirectory } from "./local-runtime-config.js";
import {
  loadPreflightValidatedLegacyV4Source,
  type LegacyV4SourcePreflightReport,
} from "./legacy-v4-source.js";
import type {
  ChainableLegacyFact,
  LegacyRealm,
} from "./legacy-v4-preflight.js";
import { isLegacyV4Realm } from "./legacy-v4-preflight.js";

const ARTIFACT_FORMAT = "memory-cortex/legacy-v4-fact-mapping";
const REPORT_FORMAT = "memory-cortex/legacy-v4-migration-report";
const ARTIFACT_VERSION = 1;
const MAX_MAPPING_BYTES = 256 * 1024 * 1024;
const SAFE_TARGET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const PORTABLE_HASH = /^sha256:[a-f0-9]{64}$/u;

export type LegacyV4MappedAuthority = Extract<
  Authority,
  "connector" | "interactive" | "session-miner"
>;

export type LegacyV4MigrationErrorCode =
  | "mapping-blocked"
  | "migration-apply-failed"
  | "migration-already-running"
  | "migration-command-invalid"
  | "migration-output-invalid"
  | "preflight-digest-mismatch"
  | "target-not-empty"
  | "target-not-isolated"
  | "target-state-diverged"
  | "target-unavailable";

export class LegacyV4MigrationError extends Error {
  override readonly name = "LegacyV4MigrationError";

  constructor(readonly code: LegacyV4MigrationErrorCode) {
    super(code);
  }
}

export interface LegacyV4LedgerPort {
  assertFact(
    fact: AssertFactRequest,
    provenance: Provenance,
    options?: MigrationCommandOptions,
  ): Promise<LedgerCommandResult>;
  supersedeFact(
    currentFactId: string,
    fact: AssertFactRequest,
    provenance: Provenance,
    options?: MigrationCommandOptions,
  ): Promise<LedgerCommandResult>;
  retractFact(
    currentFactId: string,
    reason: string,
    provenance: Provenance,
    options?: MigrationCommandOptions,
  ): Promise<LedgerCommandResult>;
  getFact(factId: string): Promise<FactRecord | null>;
  getChainHead(): Promise<{
    readonly revision: string | null;
    readonly sequence: number;
    readonly hash: string | null;
  }>;
  getCommandResult(idempotencyKey: string): Promise<{
    readonly result: LedgerCommandResult | null;
  }>;
}

interface MigrationCommandOptions {
  readonly commandId?: string;
  readonly idempotencyKey?: string;
  readonly expectedRevision?: string;
  readonly issuedAt?: string;
}

export interface LegacyV4MigrationTarget {
  readonly binding: {
    readonly installId: string;
    readonly spaceKey: string;
    readonly spaceId: string;
    readonly dataRoot: string;
    readonly isolated: true;
  };
  ledger(authority: LegacyV4MappedAuthority): Promise<LegacyV4LedgerPort>;
  assertPristine(): Promise<void>;
  close(): Promise<void>;
}

export interface LegacyV4ApplyOptions {
  readonly exportPath: string;
  readonly sidecarPath: string;
  readonly realm: LegacyRealm;
  readonly approvedPreflightDigest: string;
  readonly targetInstallId: string;
  readonly targetSpaceKey: string;
  readonly outputDirectory: string;
}

export interface LegacyV4ApplyDependencies {
  withTargetLock<T>(installId: string, operation: () => Promise<T>): Promise<T>;
  openTarget(options: {
    readonly installId: string;
    readonly spaceKey: string;
  }): Promise<LegacyV4MigrationTarget>;
}

export interface LegacyV4MigrationReport {
  readonly format: typeof REPORT_FORMAT;
  readonly version: typeof ARTIFACT_VERSION;
  readonly status: "complete";
  readonly completionScope: "canonical-fact-ledger-history";
  readonly realm: LegacyRealm;
  readonly source: {
    readonly format: string;
    readonly preflightDigest: string;
    readonly objectSha256: string;
    readonly chainHead: string;
    readonly facts: number;
    readonly currentFacts: number;
    readonly currentRetractions: number;
  };
  readonly target: {
    readonly bindingSha256: string;
    readonly finalRevision: string;
    readonly finalChainHash: string;
    readonly finalChainSequence: number;
  };
  readonly mapping: {
    readonly records: number;
    readonly chainHead: string;
    readonly artifactSha256: string;
  };
  readonly transformations: {
    readonly valueTypes: Readonly<
      Record<"text-to-string" | "tombstone-to-retraction", number>
    >;
    readonly authorities: Readonly<
      Record<
        | "email-miner-to-connector"
        | "interactive-to-interactive"
        | "session-miner-to-session-miner",
        number
      >
    >;
    readonly nonPortableFieldsRetainedInSourceEvidence: readonly [
      "entity_type",
      "kind",
      "source_type",
      "asserted_by",
      "schema_version",
    ];
    readonly provenance: Readonly<Record<"source-ref-to-external-id", number>>;
  };
  readonly excluded: {
    readonly nonFactRows: number;
    readonly nonFactRowsByTable: Readonly<Record<string, number>>;
    readonly cutoverPerformed: false;
    readonly clientsRegistered: false;
  };
  readonly reportDigest: string;
}

export interface LegacyV4ApplyResult {
  readonly status: "already-complete" | "completed" | "resumed";
  readonly mappedFacts: number;
  readonly appliedThisRun: number;
  readonly preflightDigest: string;
  readonly mappingArtifact: string;
  readonly reportArtifact: string;
  readonly reportDigest: string;
}

interface MappingHeader {
  readonly type: "header";
  readonly format: typeof ARTIFACT_FORMAT;
  readonly version: typeof ARTIFACT_VERSION;
  readonly realm: LegacyRealm;
  readonly sourcePreflightDigest: string;
  readonly sourceObjectSha256: string;
  readonly sourceChainHead: string;
  readonly sourceFacts: number;
  readonly targetBindingSha256: string;
  readonly headerHash: string;
}

interface MappingRecord {
  readonly type: "fact-mapping";
  readonly ordinal: number;
  readonly legacyFactId: number;
  readonly legacyFactUuidSha256: string;
  readonly logicalKeySha256: string;
  readonly sourceValueHash: string;
  readonly sourceAuthority: string;
  readonly targetAuthority: LegacyV4MappedAuthority;
  readonly action: "assert" | "retract" | "supersede";
  readonly commandId: string;
  readonly idempotencyKey: string;
  readonly targetFactId: string;
  readonly targetValueHash: string;
  readonly targetRevision: string;
  readonly targetChainSequence: number;
  readonly targetChainHash: string;
  readonly previousMappingHash: string;
  readonly mappingHash: string;
}

interface OpenMappingArtifact {
  readonly handle: FileHandle;
  readonly header: MappingHeader;
  readonly records: readonly MappingRecord[];
  readonly path: string;
  readonly reportPath: string;
}

export async function applyLegacyV4FactHistory(
  options: LegacyV4ApplyOptions,
  dependencies: LegacyV4ApplyDependencies,
): Promise<LegacyV4ApplyResult> {
  validateApplyOptions(options);
  return dependencies.withTargetLock(options.targetInstallId, () =>
    applyLegacyV4FactHistoryLocked(options, dependencies),
  );
}

async function applyLegacyV4FactHistoryLocked(
  options: LegacyV4ApplyOptions,
  dependencies: LegacyV4ApplyDependencies,
): Promise<LegacyV4ApplyResult> {
  const source = await loadPreflightValidatedLegacyV4Source({
    exportPath: options.exportPath,
    sidecarPath: options.sidecarPath,
    realm: options.realm,
  });
  if (source.report.preflightDigest !== options.approvedPreflightDigest)
    migrationFailure("preflight-digest-mismatch");
  const plan = validateAndPlanFacts(source.facts, options.realm);
  const target = await openTarget(dependencies, options);
  let artifact: OpenMappingArtifact | undefined;
  try {
    if (!target.binding.isolated) migrationFailure("target-not-isolated");
    const targetBindingSha256 = bindingDigest(target.binding, options.realm);
    const outputDirectory = await ensureMigrationOutput(
      options.outputDirectory,
    );
    artifact = await openMappingArtifact({
      outputDirectory,
      report: source.report,
      realm: options.realm,
      targetBindingSha256,
    });
    validateExistingMappings(artifact, source.facts);
    const readLedger = await target.ledger("interactive");
    const initialHead = await readLedger.getChainHead();
    const completedBefore = artifact.records.length;
    if (completedBefore === 0 && initialHead.sequence === 0)
      await target.assertPristine();
    const recoveringUnjournaledCommand =
      initialHead.sequence === completedBefore + 1;
    await validateTargetResumeState(
      readLedger,
      initialHead,
      artifact.records,
      source.facts,
      source.report,
      plan,
    );

    if (completedBefore === source.facts.length) {
      const existing = await finishMigration({
        source: source.report,
        targetBindingSha256,
        targetHead: initialHead,
        artifact,
        plan,
      });
      return resultFromReport("already-complete", 0, artifact, existing);
    }

    let priorRevision =
      artifact.records.at(-1)?.targetRevision ?? initialHead.revision;
    let priorMappingHash =
      artifact.records.at(-1)?.mappingHash ?? artifact.header.headerHash;
    const targetIds = new Map(
      artifact.records.map(({ legacyFactId, targetFactId }) => [
        legacyFactId,
        targetFactId,
      ]),
    );
    let appliedThisRun = 0;

    for (
      let index = artifact.records.length;
      index < source.facts.length;
      index += 1
    ) {
      const fact = source.facts[index];
      if (fact === undefined) migrationFailure("mapping-blocked");
      const mappedAuthority = mapAuthority(fact.authority_class);
      const ledger = await target.ledger(mappedAuthority);
      const identity = commandIdentity(
        source.report.preflightDigest,
        options.realm,
        fact.id,
      );
      const commandOptions: MigrationCommandOptions = {
        ...identity,
        issuedAt: fact.asserted_at,
        ...(priorRevision === null ? {} : { expectedRevision: priorRevision }),
      };
      const prior = await ledger.getCommandResult(identity.idempotencyKey);
      const replayingCommittedCommand = prior.result !== null;
      const result =
        prior.result ??
        (await applyOneFact({
          ledger,
          fact,
          targetIds,
          commandOptions,
          authority: mappedAuthority,
          realm: options.realm,
        }));
      if (
        result.status !== "applied" ||
        result.generatedResourceIds.length !== 1 ||
        result.chainSequence !== index + 1
      )
        migrationFailure("migration-apply-failed");
      const targetFactId = result.generatedResourceIds[0];
      if (targetFactId === undefined)
        migrationFailure("migration-apply-failed");
      const targetFact = await ledger.getFact(targetFactId);
      if (
        targetFact === null ||
        !targetFactMatchesSource(
          targetFact,
          fact,
          targetIds,
          mappedAuthority,
          options.realm,
        )
      )
        migrationFailure("target-state-diverged");
      const record = createMappingRecord({
        ordinal: index + 1,
        fact,
        targetFact,
        result,
        identity,
        authority: mappedAuthority,
        previousMappingHash: priorMappingHash,
      });
      await appendMappingRecord(artifact.handle, record);
      targetIds.set(fact.id, targetFactId);
      priorRevision = result.revision;
      priorMappingHash = record.mappingHash;
      if (!replayingCommittedCommand) appliedThisRun += 1;
    }

    const finalHead = await readLedger.getChainHead();
    const completeRecords = [
      ...artifact.records,
      ...(await readAppendedMappings(
        artifact.handle,
        artifact.header,
        artifact.records.length,
      )),
    ];
    if (completeRecords.length !== source.facts.length)
      migrationFailure("target-state-diverged");
    const completeArtifact = { ...artifact, records: completeRecords };
    const report = await finishMigration({
      source: source.report,
      targetBindingSha256,
      targetHead: finalHead,
      artifact: completeArtifact,
      plan,
    });
    return resultFromReport(
      completedBefore === 0 && !recoveringUnjournaledCommand
        ? "completed"
        : "resumed",
      appliedThisRun,
      completeArtifact,
      report,
    );
  } catch (error) {
    if (
      error instanceof LegacyV4MigrationError ||
      (error instanceof Error && error.name === "LegacyV4PreflightError")
    )
      throw error;
    migrationFailure("migration-apply-failed");
  } finally {
    await artifact?.handle.close().catch(() => undefined);
    await target.close().catch(() => undefined);
  }
  migrationFailure("migration-apply-failed");
}

interface MigrationPlanSummary {
  readonly currentFacts: number;
  readonly currentRetractions: number;
  readonly retractions: number;
  readonly sourceReferences: number;
  readonly authorities: Record<
    | "email-miner-to-connector"
    | "interactive-to-interactive"
    | "session-miner-to-session-miner",
    number
  >;
}

function validateAndPlanFacts(
  facts: readonly ChainableLegacyFact[],
  realm: LegacyRealm,
): MigrationPlanSummary {
  if (facts.length === 0) migrationFailure("mapping-blocked");
  const byId = new Map<number, ChainableLegacyFact>();
  const factUuids = new Set<string>();
  const currentByLogicalKey = new Map<string, number>();
  const authorities: MigrationPlanSummary["authorities"] = {
    "email-miner-to-connector": 0,
    "interactive-to-interactive": 0,
    "session-miner-to-session-miner": 0,
  };
  let retractions = 0;
  let sourceReferences = 0;
  let lastId = 0;
  for (const fact of facts) {
    const logicalKey = logicalKeyDigest(fact);
    const currentId = currentByLogicalKey.get(logicalKey);
    if (
      fact.id <= lastId ||
      !timestamp(fact.valid_from) ||
      !timestamp(fact.asserted_at) ||
      fact.valid_until !== null ||
      fact.archived !== 0 ||
      fact.archived_at !== null ||
      fact.value_type !== "text" ||
      factUuids.has(fact.fact_uuid) ||
      fact.entity_id.length === 0 ||
      fact.path.length === 0 ||
      fact.attribute.length === 0 ||
      fact.source_type.length === 0 ||
      fact.confidence < 0 ||
      fact.confidence > 1
    )
      migrationFailure("mapping-blocked");
    const authority = mapAuthority(fact.authority_class);
    const mapped = mappedFact(fact);
    const provenance = migrationProvenance(fact, authority, realm);
    const parsedFact = AssertFactRequestSchema.safeParse(mapped);
    const parsedProvenance = ProvenanceSchema.safeParse(provenance);
    if (
      !TimestampSchema.safeParse(fact.asserted_at).success ||
      !parsedFact.success ||
      JSON.stringify(parsedFact.data) !== JSON.stringify(mapped) ||
      !parsedProvenance.success ||
      JSON.stringify(parsedProvenance.data) !== JSON.stringify(provenance)
    )
      migrationFailure("mapping-blocked");
    if (fact.is_tombstone === 1) retractions += 1;
    if (fact.source_ref !== null) sourceReferences += 1;
    authorities[authorityTransformation(fact.authority_class)] += 1;
    if (fact.replaces === null) {
      if (currentId !== undefined || fact.is_tombstone !== 0)
        migrationFailure("mapping-blocked");
    } else {
      const parent = byId.get(fact.replaces);
      if (
        parent === undefined ||
        currentId !== parent.id ||
        logicalKeyDigest(parent) !== logicalKey ||
        (fact.is_tombstone === 1 && fact.confidence !== parent.confidence)
      )
        migrationFailure("mapping-blocked");
    }
    if (
      authority !== "interactive" &&
      authority !== "session-miner" &&
      authority !== "connector"
    )
      migrationFailure("mapping-blocked");
    byId.set(fact.id, fact);
    factUuids.add(fact.fact_uuid);
    currentByLogicalKey.set(logicalKey, fact.id);
    lastId = fact.id;
  }
  const currentRetractions = [...currentByLogicalKey.values()].filter(
    (id) => byId.get(id)?.is_tombstone === 1,
  ).length;
  return {
    currentFacts: currentByLogicalKey.size,
    currentRetractions,
    retractions,
    sourceReferences,
    authorities,
  };
}

async function applyOneFact(options: {
  readonly ledger: LegacyV4LedgerPort;
  readonly fact: ChainableLegacyFact;
  readonly targetIds: ReadonlyMap<number, string>;
  readonly commandOptions: MigrationCommandOptions;
  readonly authority: LegacyV4MappedAuthority;
  readonly realm: LegacyRealm;
}): Promise<LedgerCommandResult> {
  const provenance = migrationProvenance(
    options.fact,
    options.authority,
    options.realm,
  );
  if (options.fact.replaces === null) {
    return options.ledger.assertFact(
      mappedFact(options.fact),
      provenance,
      options.commandOptions,
    );
  }
  const parentId = options.targetIds.get(options.fact.replaces);
  if (parentId === undefined) migrationFailure("mapping-blocked");
  if (options.fact.is_tombstone === 1) {
    return options.ledger.retractFact(
      parentId,
      "Legacy Cortex v4 canonical tombstone",
      provenance,
      options.commandOptions,
    );
  }
  return options.ledger.supersedeFact(
    parentId,
    mappedFact(options.fact),
    provenance,
    options.commandOptions,
  );
}

function mappedFact(fact: ChainableLegacyFact): AssertFactRequest {
  return {
    entityId: fact.entity_id,
    path: fact.path,
    attribute: fact.attribute,
    value: { type: "string", value: fact.value },
    confidence: fact.confidence,
    validAt: fact.valid_from,
  };
}

function migrationProvenance(
  fact: ChainableLegacyFact,
  authority: LegacyV4MappedAuthority,
  realm: LegacyRealm,
): Provenance {
  const kind =
    authority === "interactive"
      ? "interactive"
      : authority === "session-miner"
        ? "session"
        : "connector";
  return {
    kind,
    sourceId: `legacy-v4:${realm}:${fact.fact_uuid}`,
    sourceRevision: fact.value_hash,
    ...(fact.source_ref === null ? {} : { externalId: fact.source_ref }),
    observedAt: fact.asserted_at,
  };
}

function mapAuthority(value: string): LegacyV4MappedAuthority {
  switch (value) {
    case "interactive":
      return "interactive";
    case "session-miner":
      return "session-miner";
    case "email-miner":
      return "connector";
    default:
      migrationFailure("mapping-blocked");
  }
}

function authorityTransformation(
  value: string,
): keyof MigrationPlanSummary["authorities"] {
  switch (value) {
    case "interactive":
      return "interactive-to-interactive";
    case "session-miner":
      return "session-miner-to-session-miner";
    case "email-miner":
      return "email-miner-to-connector";
    default:
      migrationFailure("mapping-blocked");
  }
}

function targetFactMatchesSource(
  target: FactRecord,
  source: ChainableLegacyFact,
  priorTargetIds: ReadonlyMap<number, string>,
  authority: LegacyV4MappedAuthority,
  realm: LegacyRealm,
): boolean {
  const expectedParent =
    source.replaces === null ? undefined : priorTargetIds.get(source.replaces);
  return (
    target.entityId === source.entity_id &&
    target.path === source.path &&
    target.attribute === source.attribute &&
    target.authority === authority &&
    target.confidence === source.confidence &&
    target.validAt ===
      (source.is_tombstone === 1 ? undefined : source.valid_from) &&
    target.assertedAt === source.asserted_at &&
    target.replacesFactId === expectedParent &&
    target.tombstone === (source.is_tombstone === 1) &&
    JSON.stringify(target.provenance) ===
      JSON.stringify(migrationProvenance(source, authority, realm)) &&
    (source.is_tombstone === 1
      ? target.value === null
      : JSON.stringify(target.value) ===
        JSON.stringify({ type: "string", value: source.value }))
  );
}

function createMappingRecord(options: {
  readonly ordinal: number;
  readonly fact: ChainableLegacyFact;
  readonly targetFact: FactRecord;
  readonly result: Extract<LedgerCommandResult, { status: "applied" }>;
  readonly identity: { commandId: string; idempotencyKey: string };
  readonly authority: LegacyV4MappedAuthority;
  readonly previousMappingHash: string;
}): MappingRecord {
  const unsigned = {
    type: "fact-mapping" as const,
    ordinal: options.ordinal,
    legacyFactId: options.fact.id,
    legacyFactUuidSha256: sha256Text(options.fact.fact_uuid),
    logicalKeySha256: logicalKeyDigest(options.fact),
    sourceValueHash: options.fact.value_hash,
    sourceAuthority: options.fact.authority_class,
    targetAuthority: options.authority,
    action: factAction(options.fact),
    commandId: options.identity.commandId,
    idempotencyKey: options.identity.idempotencyKey,
    targetFactId: options.targetFact.factId,
    targetValueHash: options.targetFact.valueHash,
    targetRevision: options.result.revision,
    targetChainSequence: options.result.chainSequence,
    targetChainHash: options.result.chainHash,
    previousMappingHash: options.previousMappingHash,
  };
  return Object.freeze({
    ...unsigned,
    mappingHash: mappingRecordHash(unsigned),
  });
}

function mappingRecordHash(value: Omit<MappingRecord, "mappingHash">): string {
  return sha256Text(
    JSON.stringify(["memory-cortex:legacy-v4-mapping-record:v1", value]),
  );
}

async function validateTargetResumeState(
  ledger: LegacyV4LedgerPort,
  head: Awaited<ReturnType<LegacyV4LedgerPort["getChainHead"]>>,
  records: readonly MappingRecord[],
  facts: readonly ChainableLegacyFact[],
  report: LegacyV4SourcePreflightReport,
  plan: MigrationPlanSummary,
): Promise<void> {
  const count = records.length;
  if (count === 0) {
    if (head.sequence === 0 && head.revision === null && head.hash === null)
      return;
    if (head.sequence !== 1 || head.revision === null || head.hash === null)
      migrationFailure("target-not-empty");
    const first = facts[0];
    if (first === undefined) migrationFailure("target-not-empty");
    const identity = commandIdentity(
      report.preflightDigest,
      report.source.declaredRealm,
      first.id,
    );
    const recovered = await ledger.getCommandResult(identity.idempotencyKey);
    if (
      recovered.result?.status !== "applied" ||
      recovered.result.chainSequence !== 1 ||
      recovered.result.revision !== head.revision ||
      recovered.result.chainHash !== head.hash
    )
      migrationFailure("target-not-empty");
    return;
  }
  const last = records.at(-1);
  if (last === undefined) migrationFailure("target-state-diverged");
  if (
    head.sequence < count ||
    head.sequence > count + 1 ||
    (head.sequence === count &&
      (head.revision !== last.targetRevision ||
        head.hash !== last.targetChainHash))
  )
    migrationFailure("target-state-diverged");
  const priorTargetIds = new Map<number, string>();
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    const fact = facts[index];
    if (record === undefined || fact === undefined)
      migrationFailure("target-state-diverged");
    const target = await ledger.getFact(record.targetFactId);
    if (
      target === null ||
      !targetFactMatchesSource(
        target,
        fact,
        priorTargetIds,
        mapAuthority(fact.authority_class),
        report.source.declaredRealm,
      ) ||
      target.chainSequence !== record.targetChainSequence ||
      target.chainHash !== record.targetChainHash ||
      target.valueHash !== record.targetValueHash
    )
      migrationFailure("target-state-diverged");
    priorTargetIds.set(record.legacyFactId, record.targetFactId);
  }
  if (head.sequence === count + 1) {
    const next = facts[count];
    if (next === undefined) migrationFailure("target-state-diverged");
    const identity = commandIdentity(
      report.preflightDigest,
      report.source.declaredRealm,
      next.id,
    );
    const recovered = await ledger.getCommandResult(identity.idempotencyKey);
    if (
      recovered.result?.status !== "applied" ||
      recovered.result.chainSequence !== count + 1 ||
      recovered.result.revision !== head.revision ||
      recovered.result.chainHash !== head.hash
    )
      migrationFailure("target-state-diverged");
  }
  if (plan.currentFacts < 0) migrationFailure("mapping-blocked");
}

function validateExistingMappings(
  artifact: OpenMappingArtifact,
  facts: readonly ChainableLegacyFact[],
): void {
  if (artifact.records.length > facts.length)
    migrationFailure("target-state-diverged");
  let priorHash = artifact.header.headerHash;
  for (let index = 0; index < artifact.records.length; index += 1) {
    const record = artifact.records[index];
    const fact = facts[index];
    if (record === undefined || fact === undefined)
      migrationFailure("target-state-diverged");
    const identity = commandIdentity(
      artifact.header.sourcePreflightDigest,
      artifact.header.realm,
      fact.id,
    );
    const expectedHash = mappingRecordHash(stripMappingHash(record));
    if (
      record.ordinal !== index + 1 ||
      record.targetChainSequence !== index + 1 ||
      record.legacyFactId !== fact.id ||
      record.legacyFactUuidSha256 !== sha256Text(fact.fact_uuid) ||
      record.logicalKeySha256 !== logicalKeyDigest(fact) ||
      record.sourceValueHash !== fact.value_hash ||
      record.sourceAuthority !== fact.authority_class ||
      record.targetAuthority !== mapAuthority(fact.authority_class) ||
      record.action !== factAction(fact) ||
      record.commandId !== identity.commandId ||
      record.idempotencyKey !== identity.idempotencyKey ||
      record.previousMappingHash !== priorHash ||
      record.mappingHash !== expectedHash
    )
      migrationFailure("target-state-diverged");
    priorHash = record.mappingHash;
  }
}

function stripMappingHash(
  record: MappingRecord,
): Omit<MappingRecord, "mappingHash"> {
  const unsigned = { ...record } as Partial<MappingRecord>;
  Reflect.deleteProperty(unsigned, "mappingHash");
  return unsigned as Omit<MappingRecord, "mappingHash">;
}

async function openMappingArtifact(options: {
  readonly outputDirectory: string;
  readonly report: LegacyV4SourcePreflightReport;
  readonly realm: LegacyRealm;
  readonly targetBindingSha256: string;
}): Promise<OpenMappingArtifact> {
  const prefix = `legacy-v4-${options.realm}-${options.report.preflightDigest.slice(0, 16)}-${options.targetBindingSha256.slice(0, 16)}`;
  const path = join(options.outputDirectory, `${prefix}.mapping.ndjson`);
  const reportPath = join(options.outputDirectory, `${prefix}.report.json`);
  const headerWithoutHash = {
    type: "header" as const,
    format: ARTIFACT_FORMAT as typeof ARTIFACT_FORMAT,
    version: ARTIFACT_VERSION as typeof ARTIFACT_VERSION,
    realm: options.realm,
    sourcePreflightDigest: options.report.preflightDigest,
    sourceObjectSha256: options.report.integrity.objectSha256,
    sourceChainHead: options.report.integrity.chainHead,
    sourceFacts: options.report.integrity.chainRows,
    targetBindingSha256: options.targetBindingSha256,
  };
  const expectedHeader: MappingHeader = {
    ...headerWithoutHash,
    headerHash: sha256Text(
      JSON.stringify([
        "memory-cortex:legacy-v4-mapping-header:v1",
        headerWithoutHash,
      ]),
    ),
  };
  let handle: FileHandle;
  try {
    handle = await open(
      path,
      constants.O_RDWR |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_EXCL |
        noFollowFlag(),
      0o600,
    );
    await handle.writeFile(`${JSON.stringify(expectedHeader)}\n`, "utf8");
    await handle.sync();
    await syncDirectory(options.outputDirectory);
  } catch (error) {
    if (!filesystemCode(error, "EEXIST"))
      migrationFailure("migration-output-invalid");
    try {
      handle = await open(
        path,
        constants.O_RDWR | constants.O_APPEND | noFollowFlag(),
      );
    } catch {
      migrationFailure("migration-output-invalid");
    }
  }
  try {
    await assertPrivateArtifact(handle);
    const records = await parseMappingArtifact(handle, expectedHeader);
    return { handle, header: expectedHeader, records, path, reportPath };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

async function parseMappingArtifact(
  handle: FileHandle,
  expectedHeader: MappingHeader,
): Promise<MappingRecord[]> {
  const metadata = await handle.stat();
  if (metadata.size < 2 || metadata.size > MAX_MAPPING_BYTES)
    migrationFailure("migration-output-invalid");
  let bytes = await readArtifactBytes(handle);
  const lastNewline = bytes.lastIndexOf(0x0a);
  if (lastNewline < 1) migrationFailure("migration-output-invalid");
  if (lastNewline !== bytes.byteLength - 1) {
    await handle.truncate(lastNewline + 1);
    await handle.sync();
    bytes = bytes.subarray(0, lastNewline + 1);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    migrationFailure("migration-output-invalid");
  }
  const lines = text.split("\n");
  if (lines.at(-1) !== "") migrationFailure("migration-output-invalid");
  lines.pop();
  let header: unknown;
  try {
    header = JSON.parse(lines.shift() ?? "");
  } catch {
    migrationFailure("migration-output-invalid");
  }
  if (JSON.stringify(header) !== JSON.stringify(expectedHeader))
    migrationFailure("target-state-diverged");
  return lines.map((line) => parseMappingRecord(line));
}

async function readAppendedMappings(
  handle: FileHandle,
  header: MappingHeader,
  skip: number,
): Promise<MappingRecord[]> {
  const records = await parseMappingArtifact(handle, header);
  return records.slice(skip);
}

function parseMappingRecord(line: string): MappingRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    migrationFailure("migration-output-invalid");
  }
  if (!record(parsed) || !exactMappingRecord(parsed))
    migrationFailure("migration-output-invalid");
  return parsed as unknown as MappingRecord;
}

function exactMappingRecord(value: Record<string, unknown>): boolean {
  const keys = [
    "action",
    "commandId",
    "idempotencyKey",
    "legacyFactId",
    "legacyFactUuidSha256",
    "logicalKeySha256",
    "mappingHash",
    "ordinal",
    "previousMappingHash",
    "sourceAuthority",
    "sourceValueHash",
    "targetAuthority",
    "targetChainHash",
    "targetChainSequence",
    "targetFactId",
    "targetRevision",
    "targetValueHash",
    "type",
  ];
  return (
    Object.keys(value).sort().join("|") === keys.sort().join("|") &&
    value["type"] === "fact-mapping" &&
    positiveInteger(value["ordinal"]) &&
    positiveInteger(value["legacyFactId"]) &&
    [
      "legacyFactUuidSha256",
      "logicalKeySha256",
      "mappingHash",
      "previousMappingHash",
      "sourceValueHash",
    ].every(
      (key) => typeof value[key] === "string" && SHA256.test(value[key]),
    ) &&
    ["targetChainHash", "targetValueHash"].every(
      (key) => typeof value[key] === "string" && PORTABLE_HASH.test(value[key]),
    ) &&
    [
      "commandId",
      "idempotencyKey",
      "sourceAuthority",
      "targetFactId",
      "targetRevision",
    ].every((key) => typeof value[key] === "string" && value[key].length > 0) &&
    ["interactive", "session-miner", "connector"].includes(
      String(value["targetAuthority"]),
    ) &&
    ["assert", "supersede", "retract"].includes(String(value["action"])) &&
    positiveInteger(value["targetChainSequence"])
  );
}

async function appendMappingRecord(
  handle: FileHandle,
  record: MappingRecord,
): Promise<void> {
  try {
    await assertPrivateArtifact(handle);
    await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
    await handle.sync();
  } catch (error) {
    if (error instanceof LegacyV4MigrationError) throw error;
    migrationFailure("migration-output-invalid");
  }
}

async function finishMigration(options: {
  readonly source: LegacyV4SourcePreflightReport;
  readonly targetBindingSha256: string;
  readonly targetHead: {
    readonly revision: string | null;
    readonly sequence: number;
    readonly hash: string | null;
  };
  readonly artifact: OpenMappingArtifact;
  readonly plan: MigrationPlanSummary;
}): Promise<LegacyV4MigrationReport> {
  const last = options.artifact.records.at(-1);
  if (
    last === undefined ||
    options.targetHead.revision === null ||
    options.targetHead.hash === null ||
    options.targetHead.sequence !== options.source.integrity.chainRows ||
    options.targetHead.revision !== last.targetRevision ||
    options.targetHead.hash !== last.targetChainHash
  )
    migrationFailure("target-state-diverged");
  const mappingBytes = await readArtifactBytes(options.artifact.handle);
  const unsigned = {
    format: REPORT_FORMAT as typeof REPORT_FORMAT,
    version: ARTIFACT_VERSION as typeof ARTIFACT_VERSION,
    status: "complete" as const,
    completionScope: "canonical-fact-ledger-history" as const,
    realm: options.source.source.declaredRealm,
    source: {
      format: options.source.source.exportFormat,
      preflightDigest: options.source.preflightDigest,
      objectSha256: options.source.integrity.objectSha256,
      chainHead: options.source.integrity.chainHead,
      facts: options.source.integrity.chainRows,
      currentFacts: options.plan.currentFacts,
      currentRetractions: options.plan.currentRetractions,
    },
    target: {
      bindingSha256: options.targetBindingSha256,
      finalRevision: options.targetHead.revision,
      finalChainHash: options.targetHead.hash,
      finalChainSequence: options.targetHead.sequence,
    },
    mapping: {
      records: options.artifact.records.length,
      chainHead: last.mappingHash,
      artifactSha256: sha256Bytes(mappingBytes),
    },
    transformations: {
      valueTypes: {
        "text-to-string":
          options.source.integrity.chainRows - options.plan.retractions,
        "tombstone-to-retraction": options.plan.retractions,
      },
      authorities: options.plan.authorities,
      nonPortableFieldsRetainedInSourceEvidence: [
        "entity_type",
        "kind",
        "source_type",
        "asserted_by",
        "schema_version",
      ] as const,
      provenance: {
        "source-ref-to-external-id": options.plan.sourceReferences,
      },
    },
    excluded: {
      nonFactRows:
        options.source.integrity.bodyRows - options.source.integrity.chainRows,
      nonFactRowsByTable: Object.fromEntries(
        Object.entries(options.source.counts).filter(
          ([table]) => table !== "facts",
        ),
      ),
      cutoverPerformed: false as const,
      clientsRegistered: false as const,
    },
  };
  const report: LegacyV4MigrationReport = {
    ...unsigned,
    reportDigest: sha256Text(
      JSON.stringify(["memory-cortex:legacy-v4-migration-report:v1", unsigned]),
    ),
  };
  await writeReportExclusive(options.artifact.reportPath, report);
  return report;
}

async function loadCompletedReport(
  path: string,
  sourceDigest: string,
  targetDigest: string,
): Promise<LegacyV4MigrationReport | null> {
  try {
    const handle = await open(path, constants.O_RDONLY | noFollowFlag());
    try {
      await assertPrivateArtifact(handle);
      const metadata = await handle.stat();
      if (metadata.size < 2 || metadata.size > MAX_MAPPING_BYTES)
        migrationFailure("migration-output-invalid");
      const parsed: unknown = JSON.parse(
        (await readArtifactBytes(handle)).toString("utf8"),
      );
      if (
        !record(parsed) ||
        parsed["format"] !== REPORT_FORMAT ||
        parsed["version"] !== ARTIFACT_VERSION ||
        parsed["status"] !== "complete" ||
        !record(parsed["source"]) ||
        parsed["source"]["preflightDigest"] !== sourceDigest ||
        !record(parsed["target"]) ||
        parsed["target"]["bindingSha256"] !== targetDigest ||
        typeof parsed["reportDigest"] !== "string"
      )
        migrationFailure("target-state-diverged");
      const { reportDigest, ...unsigned } = parsed;
      const expected = sha256Text(
        JSON.stringify([
          "memory-cortex:legacy-v4-migration-report:v1",
          unsigned,
        ]),
      );
      if (reportDigest !== expected) migrationFailure("target-state-diverged");
      return parsed as unknown as LegacyV4MigrationReport;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (filesystemCode(error, "ENOENT")) return null;
    if (error instanceof LegacyV4MigrationError) throw error;
    migrationFailure("migration-output-invalid");
  }
}

async function writeReportExclusive(
  path: string,
  report: LegacyV4MigrationReport,
): Promise<void> {
  const existing = await loadCompletedReport(
    path,
    report.source.preflightDigest,
    report.target.bindingSha256,
  );
  if (existing !== null) {
    if (existing.reportDigest !== report.reportDigest)
      migrationFailure("target-state-diverged");
    return;
  }
  const temporary = `${path}.${sha256Text(report.reportDigest).slice(0, 16)}.tmp`;
  const staged = await loadStagedReport(
    temporary,
    report.source.preflightDigest,
    report.target.bindingSha256,
  );
  if (staged !== null) {
    if (staged.reportDigest !== report.reportDigest)
      migrationFailure("target-state-diverged");
    await rename(temporary, path);
    await syncDirectory(dirname(path));
    return;
  }
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        noFollowFlag(),
      0o600,
    );
    await handle.writeFile(`${JSON.stringify(report, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    if (error instanceof LegacyV4MigrationError) throw error;
    migrationFailure("migration-output-invalid");
  }
}

async function loadStagedReport(
  path: string,
  sourceDigest: string,
  targetDigest: string,
): Promise<LegacyV4MigrationReport | null> {
  try {
    return await loadCompletedReport(path, sourceDigest, targetDigest);
  } catch (error) {
    if (
      !(error instanceof LegacyV4MigrationError) ||
      error.code !== "migration-output-invalid"
    )
      throw error;
    let handle: FileHandle | undefined;
    try {
      handle = await open(path, constants.O_RDONLY | noFollowFlag());
      await assertPrivateArtifact(handle);
    } catch (recoveryError) {
      if (recoveryError instanceof LegacyV4MigrationError) throw recoveryError;
      migrationFailure("migration-output-invalid");
    } finally {
      await handle?.close().catch(() => undefined);
    }
    await rm(path);
    await syncDirectory(dirname(path));
    return null;
  }
}

async function syncDirectory(path: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | noFollowFlag(),
    );
    const metadata = await handle.stat();
    if (!metadata.isDirectory()) migrationFailure("migration-output-invalid");
    await handle.sync();
  } catch (error) {
    if (error instanceof LegacyV4MigrationError) throw error;
    migrationFailure("migration-output-invalid");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function ensureMigrationOutput(path: string): Promise<string> {
  if (!isAbsolute(path)) migrationFailure("migration-command-invalid");
  try {
    return await ensurePrivateStateDirectory(path);
  } catch {
    migrationFailure("migration-output-invalid");
  }
}

async function assertPrivateArtifact(handle: FileHandle): Promise<void> {
  const metadata = await handle.stat();
  const currentUid = process.getuid?.();
  if (
    !metadata.isFile() ||
    metadata.nlink !== 1 ||
    (currentUid !== undefined && metadata.uid !== currentUid) ||
    (metadata.mode & 0o077) !== 0
  )
    migrationFailure("migration-output-invalid");
}

async function readArtifactBytes(handle: FileHandle): Promise<Buffer> {
  const metadata = await handle.stat();
  if (metadata.size < 0 || metadata.size > MAX_MAPPING_BYTES)
    migrationFailure("migration-output-invalid");
  const bytes = Buffer.alloc(metadata.size);
  let offset = 0;
  while (offset < bytes.byteLength) {
    const read = await handle.read(
      bytes,
      offset,
      bytes.byteLength - offset,
      offset,
    );
    if (read.bytesRead < 1) migrationFailure("migration-output-invalid");
    offset += read.bytesRead;
  }
  return bytes;
}

async function openTarget(
  dependencies: LegacyV4ApplyDependencies,
  options: LegacyV4ApplyOptions,
): Promise<LegacyV4MigrationTarget> {
  try {
    const target = await dependencies.openTarget({
      installId: options.targetInstallId,
      spaceKey: options.targetSpaceKey,
    });
    if (
      target.binding.installId !== options.targetInstallId ||
      target.binding.spaceKey !== options.targetSpaceKey
    )
      migrationFailure("target-not-isolated");
    return target;
  } catch (error) {
    if (error instanceof LegacyV4MigrationError) throw error;
    migrationFailure("target-unavailable");
  }
}

function validateApplyOptions(options: LegacyV4ApplyOptions): void {
  if (
    !isAbsolute(options.exportPath) ||
    !isAbsolute(options.sidecarPath) ||
    !isAbsolute(options.outputDirectory) ||
    !isLegacyV4Realm(options.realm) ||
    !SHA256.test(options.approvedPreflightDigest) ||
    !SAFE_TARGET_ID.test(options.targetInstallId) ||
    !SAFE_TARGET_ID.test(options.targetSpaceKey)
  )
    migrationFailure("migration-command-invalid");
}

function commandIdentity(
  preflightDigest: string,
  realm: LegacyRealm,
  factId: number,
): { commandId: string; idempotencyKey: string } {
  const digest = sha256Text(
    JSON.stringify([
      "memory-cortex:legacy-v4-command:v1",
      preflightDigest,
      realm,
      factId,
    ]),
  );
  return {
    commandId: `legacy-v4-command-${digest}`,
    idempotencyKey: `legacy-v4-idempotency-${digest}`,
  };
}

function bindingDigest(
  binding: LegacyV4MigrationTarget["binding"],
  realm: LegacyRealm,
): string {
  return sha256Text(
    JSON.stringify([
      "memory-cortex:legacy-v4-target-binding:v1",
      realm,
      binding.installId,
      binding.spaceKey,
      binding.spaceId,
      binding.dataRoot,
    ]),
  );
}

function factAction(fact: ChainableLegacyFact): MappingRecord["action"] {
  if (fact.is_tombstone === 1) return "retract";
  return fact.replaces === null ? "assert" : "supersede";
}

function logicalKeyDigest(fact: ChainableLegacyFact): string {
  return sha256Text(
    JSON.stringify([fact.entity_id, fact.path, fact.attribute]),
  );
}

function resultFromReport(
  status: LegacyV4ApplyResult["status"],
  appliedThisRun: number,
  artifact: OpenMappingArtifact,
  report: LegacyV4MigrationReport,
): LegacyV4ApplyResult {
  return {
    status,
    mappedFacts: report.mapping.records,
    appliedThisRun,
    preflightDigest: report.source.preflightDigest,
    mappingArtifact: basename(artifact.path),
    reportArtifact: basename(artifact.reportPath),
    reportDigest: report.reportDigest,
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function timestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Bytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function noFollowFlag(): number {
  return constants.O_NOFOLLOW ?? 0;
}

function filesystemCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

function migrationFailure(code: LegacyV4MigrationErrorCode): never {
  throw new LegacyV4MigrationError(code);
}
