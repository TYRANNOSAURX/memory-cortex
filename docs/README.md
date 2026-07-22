# Memory Cortex documentation

Start with the path that matches what you are trying to do.

| Goal | Start here |
| --- | --- |
| Understand the product | [Product overview](PRODUCT-OVERVIEW.md) |
| See the data and agent lifecycle | [How Memory Cortex works](HOW-IT-WORKS.md) |
| Install the source preview | [Installation guide](../INSTALL.md) |
| Try the local source build | [Sixty-second demo](DEMO.md) and [examples](EXAMPLES.md) |
| Install and operate local mode | [Local mode](LOCAL-MODE.md) and [operations](OPERATIONS.md) |
| Keep a public checkout and private live installations | [Deployment operating model](DEPLOYMENT-OPERATING-MODEL.md) |
| Connect an MCP client | [MCP clients](MCP-CLIENTS.md) |
| Add a source connector | [Connector SDK](CONNECTOR-SDK.md) |
| Migrate an older memory system | [Cutover checklist](CUTOVER-CHECKLIST.md) and [Cortex v4 importer](MIGRATING-FROM-CORTEX-V4.md) |
| Back up or recover an installation | [Backup and restore](BACKUP-RESTORE.md) |
| Get a direct answer to a common question | [FAQ](FAQ.md) |
| Review architecture and trust boundaries | [Architecture](../ARCHITECTURE.md), [diagrams](ARCHITECTURE-DIAGRAMS.md), and [threat model](THREAT-MODEL.md) |
| Prepare a public source release | [Publication checklist](PUBLICATION-CHECKLIST.md) |
| Review the current release decision | [Release readiness](RELEASE-READINESS-2026-07-21.md) |
| Review the native product experience | [macOS UI audit](UI-AUDIT-2026-07-21.md) |
| Review the historical independent audit | [Public source audit](PUBLIC-SOURCE-AUDIT.md) |
| Troubleshoot a failure | [Troubleshooting](TROUBLESHOOTING.md) |

## Reference material

- [Product specification](PRODUCT-SPEC.md)
- [Cloud and local parity matrix](PARITY-MATRIX.md)
- [Provider cost model](PROVIDER-COSTS.md)
- [Upgrade policy](UPGRADING.md)
- [Release process](RELEASING.md)
- [Architecture decisions](#architecture-decisions)
- [Acceptance evidence](#acceptance-evidence)

### Architecture decisions

- [ADR-0001: Cloudflare Access and hostname](ADR-0001-cloudflare-access-and-hostname.md)
- [ADR-0002: local vector store](ADR-0002-local-vector-store.md)
- [ADR-0003: local inference profiles](ADR-0003-local-inference-profiles.md)
- [ADR-0004: connector trust boundary](ADR-0004-connector-trust-boundary.md)
- [ADR-0005: native macOS control plane](ADR-0005-native-macos-control-plane.md)

### Acceptance evidence

The phase records preserve what was actually tested and what remains external.
They are evidence, not setup guides:

- [Cloud source candidate](PHASE1-ACCEPTANCE.md)
- [Local source candidate](PHASE2-ACCEPTANCE.md)
- [Ecosystem source candidate](PHASE3-ACCEPTANCE.md)
- [Connector SDK](PHASE3.1-ACCEPTANCE.md)
- [Native macOS companion](PHASE5-ACCEPTANCE.md)
- [Release-candidate decision](acceptance/PHASE-4.5-GO-NO-GO.md)
