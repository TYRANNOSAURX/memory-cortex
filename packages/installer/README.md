# `@memory-cortex/installer`

Provider-neutral orchestration for probe, plan, confirmation, apply, verify,
resume, and rollback. Provider API calls and operating-system persistence are
injected at the boundary.

The journal contains fixed state, ownership tags, desired hashes, resource
origins, provider resource identifiers, pending provider receipts, and a
renewable operation lease. A driver records the exact provider ID immediately
after each side effect; the engine removes that pending receipt atomically when
the final applied resource is committed. Resume adopts only a recorded exact ID
whose live ownership metadata still matches. Plan hashes are recomputed before
mutation, and apply, verify, and rollback receive separate stable idempotency
keys.

Provisioning credentials are opaque runtime references passed separately. A
failed prepare releases its credential immediately. A successful prepare
transfers credential ownership to the caller until apply/rollback consumes it
or the caller explicitly invokes `releaseCredential()` when confirmation is
cancelled.

Rollback reads live provider ownership immediately before mutation. Confirmed
absence completes an interrupted rollback, while foreign or unknown ownership
fails closed. Pending receipts are rollback targets even when a crash prevented
the final resource commit. Adopted and irreversible resources remain journaled
and produce `rollback-incomplete`; updated resources require an opaque restore
token.

This package is not the user-facing CLI. The executable `init`, lifecycle,
`doctor`, hidden input, structural client-config mergers, and concrete
Cloudflare composition live in the `memory-cortex` CLI package.
