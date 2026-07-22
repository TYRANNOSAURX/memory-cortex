# One-time session spool requeue

`session-requeue` moves unfinished SessionEnd work from a read-only Cortex v4
spool snapshot into one explicit local Memory Cortex installation and space. It
does not change the source database or transcript files.

## Safety contract

- Use a consistent, closed copy of `spool.db`, not a database being written by
  the old agent. The copy must be an owner-private, single-link regular file
  with no `-wal` or `-journal` sidecar.
- The source is opened without following its final path and copied from that
  verified descriptor into an owner-private ephemeral snapshot before SQLite
  parses it. A path swap, in-place mutation, or sidecar drift is refused.
- Pass every allowed transcript root explicitly. A configured transcript root
  remains an upper bound; the command cannot widen it.
- Only nonterminal v4 session rows are considered. `done` rows are counted and
  excluded.
- A transcript is eligible only when it is an owner-private, single-link,
  regular `.jsonl` file under an allowed root, has the same UUID basename as
  the source session, uses the main `{project}/{session}.jsonl` layout, and is
  no larger than 16 MiB.
- Preflight reads spool metadata and transcript file stats only. It does not
  read transcript content or modify the target.
- Apply re-runs preflight and requires its exact digest, which commits to the
  complete non-secret target config. Each eligible file is
  then descriptor-stably read, mechanically cleaned, secret-scrubbed, bounded,
  and enqueued through the same opaque identity used by the live local
  SessionEnd hook.
- The target config and installed runtime assets are reloaded and verified while
  the target lifecycle lock is held. A preserved config from an uninstalled
  runtime is not an eligible target, and the source database may not alias the
  target's `cortex.sqlite` file.
- Durable target rows contain sanitized source text plus opaque hashes. Source
  paths and raw session IDs are not persisted by the requeue boundary and are
  never printed by this command.
- Missing, oversized, unsafe, invalid, and duplicate source rows remain
  explicit exclusion counts committed by `exclusionDigest`.
- Re-running apply is safe. The target spool deduplicates an unchanged session
  and sanitized transcript. An interrupted run can be resumed with the same
  preflight/apply sequence.

Deferred nonterminal v4 rows are intentionally made eligible during this
one-time drain. Their exact number is reported as `deferredEligible`; the old
deferral flag is not silently discarded.

An `exact-only` target is refused because it has no session extractor and could
not drain the imported work.

## Preflight

```sh
memory-cortex session-requeue preflight \
  --from /absolute/path/to/spool.db \
  --install-id install-a \
  --space space-1 \
  --root /absolute/path/to/transcript-root
```

The JSON result contains only the target IDs, exact counts, an
`exclusionDigest`, and an `approvalDigest`. Review and retain that result as the
migration receipt.

## Apply

```sh
memory-cortex session-requeue apply \
  --from /absolute/path/to/spool.db \
  --install-id install-a \
  --space space-1 \
  --root /absolute/path/to/transcript-root \
  --approve 64-character-preflight-digest
```

The apply result accounts for every preflight-eligible item as `created`,
`duplicate`, `empty`, or `refused`. The command fails before opening the target
spool when the approved source, target, roots, exclusions, or transcript stats
have drifted.
