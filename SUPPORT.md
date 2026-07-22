# Support

Memory Cortex is community-supported self-hosted software. No response time,
uptime, data-recovery, or compatibility service level is promised.

## Where to ask

- Use GitHub Issues for reproducible defects, documentation gaps, and
  non-sensitive design proposals.
- Use the repository Security tab for vulnerabilities; see
  [SECURITY.md](SECURITY.md).

Before filing a defect, run the applicable read-only diagnostic and include its
fixed-code JSON result:

```sh
memory-cortex doctor local --install-id INSTALL_ID
memory-cortex doctor --config ./memory-cortex.json
```

Also include the package version, Node version, operating-system family and
architecture, deployment mode, model profile, exact command, and a minimal
synthetic reproduction. Remove source text, file paths, display names, account
identifiers, hostnames, tokens, email addresses, database files, and backups.
The cloud `doctor` output includes a bounded support bundle intended for this
purpose; review even that fixed-output object before sharing.

## Support boundary

Maintainers can investigate Memory Cortex source behavior and documented
integration contracts. Operators remain responsible for:

- Cloudflare, model-provider, OAuth-provider, npm, operating-system, and MCP
  client accounts, availability, quotas, prices, and policy changes;
- backups, storage retention, full-disk encryption, host access, and recovery
  drills;
- reviewing third-party connectors, which currently run as trusted in-process
  code;
- registering provider applications and granting least-privilege consent; and
- preserving the original artifact and verified backup before an upgrade.

Unsupported environments or hand-edited state may receive best-effort guidance
but are not release-qualified. Never post credentials or real memory content.
