# Phase 3 ecosystem and polish acceptance

Date: 2026-07-19

Status: **source program complete; full provider-live acceptance remains
open**.

Phase 3 stabilized the public connector contract, added the ecosystem
connectors and authoring examples, broadened MCP-client coverage, built the
optional read-only dashboard, proved independent connector authoring, and
added upgrade and capacity policy. The source work is complete and passes the
repository quality gates. The roadmap's stronger live-provider and historical
release evidence remains a hard Phase 4 no-go rather than an implied pass.

## Milestone results

| Milestone | Evidence | Decision |
| --- | --- | --- |
| 3.1 stable connector SDK | [`PHASE3.1-ACCEPTANCE.md`](PHASE3.1-ACCEPTANCE.md) | Accepted; public registry provenance deferred to Phase 4 |
| 3.2 additional connectors | [`acceptance/PHASE-3.2-CONNECTORS.md`](acceptance/PHASE-3.2-CONNECTORS.md) | Source accepted; Slack, Notion, CalDAV, and JMAP live sandboxes remain open |
| 3.3 MCP clients | [`acceptance/PHASE-3.3-MCP-CLIENTS.md`](acceptance/PHASE-3.3-MCP-CLIENTS.md) | Accepted; 14-tool protocol/config smoke passes for generic MCP, Claude Desktop, and Cursor, with hooks claimed only for Claude Code |
| 3.4 optional dashboard | [`acceptance/PHASE-3.4-DASHBOARD.md`](acceptance/PHASE-3.4-DASHBOARD.md) | Optional source accepted; real TLS/auth deployment and human screen-reader review remain open and are not base-v1 source gates |
| 3.5 third-party proof | [`acceptance/PHASE-3.5-THIRD-PARTY.md`](acceptance/PHASE-3.5-THIRD-PARTY.md) | Accepted; an uninvolved author built and packed an RSS/Atom connector using only public SDK material |
| 3.6 upgrade and capacity | [`acceptance/PHASE-3.6-UPGRADE-CAPACITY.md`](acceptance/PHASE-3.6-UPGRADE-CAPACITY.md) | Source accepted; real prior-RC, cloud capacity, and real-model timing remain release/environment gates |

## Exit criteria

| Phase 3 exit criterion | Result |
| --- | --- |
| Public connector SDK is sufficient for a third party | Passed through standalone packed-SDK examples and the independent RSS/Atom proof |
| Required ecosystem connectors pass conformance | Passed synthetically; live provider sandboxes are unproven |
| Client coverage and limitations are accurate | Passed through protocol/config smoke and explicit hook boundaries |
| Upgrade rehearsal passes | Passed with facts, provenance, spaces, chains, checkpoints, backups, old-build rejection, and persisted migration-catalog validation retained |
| Personal-identifier, gitleaks, and trufflehog phase-close scans pass | Passed for current source and existing history, including an out-of-tree private denylist; final frozen-history scan remains a Phase 4.5 action |

## Important residual boundaries

- Provider live harnesses require disposable accounts and destructive-test
  acknowledgement. None was available in the documented local credential
  index, so all skipped live tests remain no-go cells.
- The local-folder example is limited to an owner-controlled,
  non-adversarial tree because portable Node APIs cannot eliminate an
  intermediate-component rename race.
- The independent RSS example requires network egress controls or an
  address-validating transport to prevent DNS rebinding/private resolution.
- Third-party connector packages are trusted in-process code, not sandboxed
  extensions.
- The dashboard is optional and read-only. It has no mutation route or direct
  database binding and cannot affect ingest or MCP when unavailable.

## Decision

Phase 3's implementable source scope is complete and can enter the v1 release
candidate process. Phase 3 is not represented as fully environment-accepted
until the live provider rows pass. Those rows are carried explicitly into the
Phase 4.2 no-go matrix.
