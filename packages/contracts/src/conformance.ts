import {
  LedgerCommandEnvelopeSchema,
  LedgerCommandResultSchema,
  type LedgerCommandEnvelope,
  type LedgerCommandResult,
} from "./ledger.js";

/** Simulates a provider/runtime boundary and proves both sides use JSON wire data. */
export async function callJsonSingleWriter(
  envelope: LedgerCommandEnvelope,
  remote: (json: string) => Promise<string>,
): Promise<LedgerCommandResult> {
  const outbound = JSON.stringify(LedgerCommandEnvelopeSchema.parse(envelope));
  const inbound = await remote(outbound);
  return LedgerCommandResultSchema.parse(JSON.parse(inbound) as unknown);
}
