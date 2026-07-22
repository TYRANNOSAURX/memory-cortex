# Memory-system cutover checklist

Use this process when replacing an existing memory service with Memory Cortex.
It is intentionally separate from the format-specific
[Cortex v4 importer](MIGRATING-FROM-CORTEX-V4.md).

## Cutover flow

```mermaid
flowchart LR
  Discover["Discover readers, writers, hooks, jobs, and credentials"] --> Backup["Back up source and target"]
  Backup --> Rehearse["Rehearse import in an isolated target"]
  Rehearse --> Freeze["Freeze every legacy writer"]
  Freeze --> Delta["Capture and verify final source delta"]
  Delta --> Connect["Register new clients and hooks"]
  Connect --> Shadow["Read-only parity and isolation checks"]
  Shadow --> Cutover["Make new system sole write authority"]
  Cutover --> Disable["Disable legacy launch, cron, and project-local paths"]
  Disable --> Observe["Observe through rollback window"]
  Observe --> Retire["Retire compatibility bridge"]
```

## 1. Discover every path

Inventory by behavior, not only by process name:

- interactive MCP readers and writers;
- project-local and global MCP configuration;
- lifecycle hooks and injected instruction blocks;
- login items, launchd jobs, systemd units, containers, and cron triggers;
- session-end queues and background fact extraction;
- connectors, mail/calendar ingestion, and source cursors;
- dashboards, native applications, and health checks;
- graph or inference systems that use memory but are not part of the ledger;
- backups, restore jobs, retention jobs, and external checkpoints; and
- every credential that can authorize a legacy write.

Search both global client configuration and project-local configuration. An
unloaded login item or dormant project file can resurrect a writer later.

## 2. Establish rollback evidence

- Create immutable source exports and record exact counts and chain heads.
- Back up any separate graph, queue, or session-spool state.
- Verify file permissions, checksums, and restore readability.
- Keep the source service unchanged during rehearsal.
- Record which data is canonical, derived, missing, oversized, excluded, or
  intentionally outside migration scope.

## 3. Rehearse before touching clients

- Import into a new installation and data root.
- Prove target identity and space bindings.
- Compare history counts, current heads, tombstones, and provenance.
- Rebuild exact and semantic projections.
- Run representative exact and semantic searches without printing private
  results into logs.
- Crash and resume the importer at deterministic checkpoints.
- Verify a restored backup of the rehearsal target.

## 4. Freeze legacy writes

Stopping one daemon is insufficient. Disable all of the following where they
exist:

- direct write-capable MCP registrations;
- login agents and service managers;
- remote scheduled triggers;
- webhook, email, calendar, and session ingestors;
- project-local configuration that bypasses a read-only bridge; and
- credentials whose only purpose was legacy mutation.

Take a final source reading after the freeze. Repeat it after cutover. A count
or chain-head change is a stop condition until the writer is identified.

## 5. Connect the new system

- Register one install-aware MCP server per space.
- Install lifecycle hooks only in clients that support them.
- Bind schedulers and clients to a durable installed engine, not a source
  checkout or cache path.
- Verify every client by negotiating MCP, listing all pages of tools, calling
  health, and running a bounded synthetic memory round trip.
- Confirm that a space cannot read or mutate another space.

## 6. Handle compatibility explicitly

If old numeric IDs or response shapes are still required, place the legacy
server behind the allowlisted read-only bridge. Test that the bridge advertises
only read tools and rejects every mutation before the request reaches the old
server.

Compatibility is a timed migration state. Give it an owner, a dependency list,
and an exit condition.

## 7. Keep adjacent systems honest

A knowledge graph, search service, or inference loop may be adjacent to the
legacy memory ledger without being replaced by the new fact store. Choose one
of three explicit outcomes for each subsystem:

1. port it to a new connector or read API;
2. keep it as a separately named and monitored service; or
3. retire it with its own export and validation plan.

Do not call the whole old system decommissioned while an adjacent writer is
still active.

## 8. Decommission and observe

- Remove or explicitly disable legacy login items.
- Remove raw writer entries from global and project-local client configs.
- Disable remote schedules and webhook triggers.
- Leave rollback data read-only and access-controlled.
- Recheck source counts and chain heads through the rollback window.
- Monitor the new session queue, projection work, dead letters, backups, and
  client health.
- Retire the read-only bridge only after every dependent workflow uses the new
  contract.

## Completion evidence

A complete handoff includes:

- a before/after integration inventory;
- source and target integrity results;
- client and hook protocol evidence;
- proof that every legacy mutation attempt is unavailable;
- scheduler and login persistence checks across a restart or login cycle;
- backup and restore evidence;
- remaining dead-letter or excluded-work counts; and
- a documented rollback expiry decision.
