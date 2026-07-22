import {
  AuthInputSchema,
  ContractError,
  createAuthenticatedPrincipal,
  createSpaceContext,
  type AuthInput,
  type AuthProvider,
  type AuthenticatedPrincipal,
  type SpaceContext,
} from "@memory-cortex/contracts";
import { createTrustedInvocationContext } from "@memory-cortex/mcp/local";

import type { LocalRuntimeIdentity } from "./profile.js";
import type { LocalClock, LocalIdGenerator } from "./platform.js";

/** Fixed local-process identity. Bearer input and client-authored credentials fail closed. */
export class LocalProcessAuthProvider implements AuthProvider {
  readonly #principal: AuthenticatedPrincipal;
  readonly #space: SpaceContext;
  #closed = false;

  constructor(identity: LocalRuntimeIdentity) {
    this.#principal = createAuthenticatedPrincipal({
      principalId: identity.principalId,
      subject: "local-process",
      authority: identity.authority,
      capabilities: [...identity.capabilities],
    });
    this.#space = createSpaceContext({
      spaceId: identity.spaceId,
      principalId: identity.principalId,
      authority: identity.authority,
      capabilities: [...identity.capabilities],
    });
  }

  async authenticate(input: AuthInput): Promise<AuthenticatedPrincipal> {
    this.#assertOpen();
    const parsed = AuthInputSchema.safeParse(input);
    if (
      !parsed.success ||
      parsed.data.kind !== "local-process" ||
      parsed.data.credential !== undefined
    ) {
      throw unauthenticated();
    }
    return this.#principal;
  }

  async resolveSpace(principal: AuthenticatedPrincipal): Promise<SpaceContext> {
    this.#assertOpen();
    if (principal !== this.#principal) throw unauthenticated();
    return this.#space;
  }

  assertOpen(): void {
    this.#assertOpen();
  }

  close(): void {
    this.#closed = true;
  }

  #assertOpen(): void {
    if (this.#closed) throw unauthenticated();
  }
}

export class LocalProcessInvocationFactory {
  constructor(
    private readonly auth: LocalProcessAuthProvider,
    private readonly clock: LocalClock,
    private readonly ids: LocalIdGenerator,
  ) {}

  create() {
    this.auth.assertOpen();
    return createTrustedInvocationContext({
      invocationId: this.ids.generate("mcp-invocation"),
      observedAt: this.clock.now().toISOString(),
    });
  }
}

function unauthenticated(): ContractError {
  return new ContractError({
    protocolVersion: 1,
    code: "unauthenticated",
    message: "Local process authentication failed",
    retryable: false,
  });
}
