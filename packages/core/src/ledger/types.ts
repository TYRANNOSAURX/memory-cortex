import type {
  FactRecord,
  LedgerCommandResult,
  LedgerReadResult,
} from "@memory-cortex/contracts";

export interface CommandOptions {
  /** Keep and resubmit the resulting envelope when retrying an ambiguous call. */
  readonly commandId?: string;
  readonly idempotencyKey?: string;
  readonly expectedRevision?: string;
  readonly issuedAt?: string;
}

export type FactCommandOutcome = LedgerCommandResult;

export type ChainHead = Extract<LedgerReadResult, { type: "chain-head" }>;
export type CommandResultLookup = Extract<
  LedgerReadResult,
  { type: "command-result" }
>;

export interface ProvenanceTrail {
  readonly root: FactRecord;
  readonly ancestors: readonly FactRecord[];
  /** False when an ancestor is unavailable in this space or the depth bound is reached. */
  readonly complete: boolean;
}
