## Outcome

Describe the user-visible behavior and why this change belongs in Memory Cortex.

## Validation

List exact commands and results. Mark live-provider, clean-machine, external-
account, performance, adversarial-review, or publication evidence as unproven
when it was not observed.

## Security and compatibility

- [ ] Space selection remains server-owned and every durable operation is scoped.
- [ ] No credential, source content, provider body, identifier, or private path enters fixtures, logs, diagnostics, packages, or documentation.
- [ ] Backup, restore, migration, model-generation, connector-cursor, and public API compatibility were addressed where applicable.
- [ ] New errors are fixed, bounded, and do not expose provider or source material.
- [ ] Third-party connector changes use only public SDK entry points and disclose the trusted-code boundary.

## Release hygiene

- [ ] Focused tests pass.
- [ ] Full `corepack pnpm run ci` passes, or the reason it was not run is stated.
- [ ] `CHANGELOG.md` and operator documentation were updated for behavior changes.
- [ ] No package, binary, tag, deployment, or release was published unless this pull request is the reviewed release change and records that authorization.
