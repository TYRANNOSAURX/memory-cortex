import {
  LedgerCommandEnvelopeSchema,
  type AssertFactRequest,
  type Authority,
  type Clock,
  type Hasher,
  type IdGenerator,
  type LedgerCommand,
  type LedgerCommandEnvelope,
  type Provenance,
} from "@memory-cortex/contracts";

import { fingerprintCandidateFact } from "./dedupe.js";
import type { CommandOptions } from "./types.js";

export class LedgerCommandFactory {
  constructor(
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly hasher: Hasher,
    private readonly authority: Authority,
  ) {}

  async assertFact(
    fact: AssertFactRequest,
    provenance: Provenance,
    options: CommandOptions = {},
  ): Promise<LedgerCommandEnvelope> {
    const dedupeFingerprint = await fingerprintCandidateFact(this.hasher, {
      fact,
      provenance,
      authority: this.authority,
    });
    return this.#build(
      { type: "assert-fact", fact, provenance, dedupeFingerprint },
      options,
    );
  }

  async supersedeFact(
    currentFactId: string,
    fact: AssertFactRequest,
    provenance: Provenance,
    options: CommandOptions = {},
  ): Promise<LedgerCommandEnvelope> {
    const dedupeFingerprint = await fingerprintCandidateFact(this.hasher, {
      fact,
      provenance,
      authority: this.authority,
    });
    return this.#build(
      {
        type: "supersede-fact",
        currentFactId,
        fact,
        provenance,
        dedupeFingerprint,
      },
      options,
    );
  }

  retractFact(
    currentFactId: string,
    reason: string,
    provenance: Provenance,
    options: CommandOptions = {},
  ): LedgerCommandEnvelope {
    return this.#build(
      { type: "retract-fact", currentFactId, reason, provenance },
      options,
    );
  }

  #build(
    command: LedgerCommand,
    options: CommandOptions,
  ): LedgerCommandEnvelope {
    const envelope = LedgerCommandEnvelopeSchema.parse({
      protocolVersion: 1,
      commandId: options.commandId ?? this.ids.generate("command"),
      idempotencyKey:
        options.idempotencyKey ?? this.ids.generate("idempotency"),
      ...(options.expectedRevision === undefined
        ? {}
        : { expectedRevision: options.expectedRevision }),
      issuedAt: options.issuedAt ?? this.clock.now().toISOString(),
      command,
    });
    return deepFreeze(envelope);
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.isFrozen(value) ? value : Object.freeze(value);
}
