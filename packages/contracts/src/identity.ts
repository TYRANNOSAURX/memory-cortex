import { z } from "zod";
import { NonEmptyIdSchema } from "./primitives.js";

export const AuthoritySchema = z.enum([
  "interactive",
  "session-miner",
  "connector",
  "admin",
]);
export type Authority = z.infer<typeof AuthoritySchema>;

export const CapabilitySchema = z.enum([
  "memory:read",
  "memory:write",
  "memory:promote",
  "source:read",
  "source:manage",
  "backup:read",
  "backup:write",
  "operations:read",
  "operations:admin",
]);
export type Capability = z.infer<typeof CapabilitySchema>;

export const AuthenticatedPrincipalSchema = z
  .object({
    principalId: NonEmptyIdSchema,
    subject: NonEmptyIdSchema,
    authority: AuthoritySchema,
    capabilities: z.array(CapabilitySchema),
  })
  .strict();
export type AuthenticatedPrincipalClaims = z.infer<
  typeof AuthenticatedPrincipalSchema
>;

/** A mutation-free Set view used by trusted composition roots. */
class ImmutableSet<T> implements ReadonlySet<T> {
  readonly #values: Set<T>;

  constructor(values: Iterable<T>) {
    this.#values = new Set(values);
    Object.freeze(this);
  }

  get size(): number {
    return this.#values.size;
  }

  has(value: T): boolean {
    return this.#values.has(value);
  }

  entries(): SetIterator<[T, T]> {
    return this.#values.entries();
  }

  keys(): SetIterator<T> {
    return this.#values.keys();
  }

  values(): SetIterator<T> {
    return this.#values.values();
  }

  forEach(
    callbackfn: (value: T, value2: T, set: ReadonlySet<T>) => void,
    thisArg?: unknown,
  ): void {
    for (const value of this.#values) {
      callbackfn.call(thisArg, value, value, this);
    }
  }

  [Symbol.iterator](): SetIterator<T> {
    return this.values();
  }

  get [Symbol.toStringTag](): string {
    return "ImmutableSet";
  }
}

export interface AuthenticatedPrincipal {
  readonly principalId: string;
  readonly subject: string;
  readonly authority: Authority;
  readonly capabilities: ReadonlySet<Capability>;
}

export interface SpaceContext {
  readonly spaceId: string;
  readonly principalId: string;
  readonly authority: Authority;
  readonly capabilities: ReadonlySet<Capability>;
}

export const SpaceContextClaimsSchema = z
  .object({
    spaceId: NonEmptyIdSchema,
    principalId: NonEmptyIdSchema,
    authority: AuthoritySchema,
    capabilities: z.array(CapabilitySchema),
  })
  .strict();
export type SpaceContextClaims = z.infer<typeof SpaceContextClaimsSchema>;

export function createAuthenticatedPrincipal(
  input: unknown,
): AuthenticatedPrincipal {
  const claims = AuthenticatedPrincipalSchema.parse(input);
  return Object.freeze({
    principalId: claims.principalId,
    subject: claims.subject,
    authority: claims.authority,
    capabilities: new ImmutableSet(claims.capabilities),
  });
}

/** Only an authentication adapter/composition root should call this trusted-boundary constructor. */
export function createSpaceContext(input: unknown): SpaceContext {
  const claims = SpaceContextClaimsSchema.parse(input);
  return Object.freeze({
    spaceId: claims.spaceId,
    principalId: claims.principalId,
    authority: claims.authority,
    capabilities: new ImmutableSet(claims.capabilities),
  });
}

export function assertSpaceContext(
  value: unknown,
): asserts value is SpaceContext {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("A trusted SpaceContext is required");
  }
  const candidate = value as Partial<SpaceContext>;
  if (
    typeof candidate.spaceId !== "string" ||
    candidate.spaceId.length === 0 ||
    typeof candidate.principalId !== "string" ||
    candidate.principalId.length === 0 ||
    !AuthoritySchema.safeParse(candidate.authority).success ||
    !(candidate.capabilities instanceof ImmutableSet) ||
    !Object.isFrozen(value)
  ) {
    throw new TypeError("A trusted SpaceContext is required");
  }
}

export const AuthInputSchema = z
  .object({
    kind: z.enum(["bearer", "local-process"]),
    credential: z.string().min(1).optional(),
  })
  .strict();
export type AuthInput = z.infer<typeof AuthInputSchema>;

export interface AuthProvider {
  authenticate(input: AuthInput): Promise<AuthenticatedPrincipal>;
  resolveSpace(principal: AuthenticatedPrincipal): Promise<SpaceContext>;
}
