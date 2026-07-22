# Operations guide

This guide covers routine operation after installation. It does not replace the
[local-mode details](LOCAL-MODE.md), [upgrade policy](UPGRADING.md), or
[backup/restore runbook](BACKUP-RESTORE.md).

## Health and verification

Run the read-only doctor first:

```sh
memory-cortex doctor local --install-id INSTALL_ID
memory-cortex doctor --config ./memory-cortex.json
```

Doctor returns fixed check IDs, status, and codes. It suppresses raw provider
exceptions and source data. A cloud result includes a bounded support bundle;
review it before sharing. Local provider-auth health proves native-vault access
and key shape, not that a remote provider accepts the key.

Use `verify` when an unhealthy check should make the command fail:

```sh
memory-cortex verify local --install-id INSTALL_ID
memory-cortex verify --config ./memory-cortex.json --yes
```

Cloud verification may require the same plan confirmation used by lifecycle
operations. Keep configuration non-secret and never add provisioning tokens to
the command line or environment.

## Maintenance and connectors

Semantic profiles, mined sessions, and configured connectors use an owned
user-level launchd or systemd task. Force one local pass with:

```sh
memory-cortex maintenance run --install-id INSTALL_ID
```

For an approved local folder:

```sh
memory-cortex folder local status --install-id INSTALL_ID
memory-cortex folder local sync --install-id INSTALL_ID --connector CONNECTOR_ID
memory-cortex folder local changes --install-id INSTALL_ID --connector CONNECTOR_ID
```

When source loss or a delete/rewrite breaker pauses a connector, inspect the
sanitized `changes` proposal. Approve only the fresh digest from the state you
intend to apply. Approval is one-shot and cannot raise the configured safety
threshold. Authentication failure or permission loss must not be interpreted
as authoritative deletion.

Cloud connectors can be run with:

```sh
memory-cortex connector sync --install-id INSTALL_ID
```

Revoked or expired credentials transition to `reauth-required`. Reauthorize or
repair the owned credential references; do not paste token values into config.

## Repair and update

Preserve current state and a verified backup before either operation:

```sh
memory-cortex repair local --install-id INSTALL_ID
memory-cortex update local --install-id INSTALL_ID

memory-cortex repair --config ./memory-cortex.json --yes
memory-cortex update --config ./memory-cortex.json --yes
```

Local `update` follows the safe repair path using the executable that invoked
it. Package replacement and schema advancement must follow
[UPGRADING.md](UPGRADING.md). Never run an older binary against a database it
declares too new.

For an existing OpenAI-compatible installation whose key is missing, malformed,
rotated, or rejected, use the masked TTY flow:

```sh
memory-cortex init local \
  --install-id INSTALL_ID \
  --reenter-provider-auth \
  --yes
```

## Backup cadence and storage

Create and verify a backup before upgrades, connector retirement, host changes,
and model-generation changes. A conservative starting policy is 30 daily and
12 monthly recovery points, adjusted to the operator's risk and privacy needs.
Keep at least one copy outside the active data root. Local snapshots do not
contain credentials or model files, but they do contain private memory and
must be treated as sensitive.

Run a restore drill on a schedule and after material upgrades. A backup that
has only been created, never restored, is unproven.

## Capacity and degraded modes

- Alert before the data volume reaches 80 percent of its storage allocation.
- Rerun the capacity benchmark at the actual vector dimensions and expected
  record count; published measurements are calibration, not an SLA.
- Keep at least twice the measured RSS-growth headroom for the local vector
  process.
- During an embedding outage or generation rebuild, exact search remains
  available. Semantic search must report partial/unavailable state.
- Do not mix model generations or activate an incomplete shadow generation.

See [PROVIDER-COSTS.md](PROVIDER-COSTS.md) for the parameterized cost model.

## Uninstall and retention

```sh
memory-cortex uninstall local --install-id INSTALL_ID --yes
memory-cortex uninstall --config ./memory-cortex.json --yes
```

Uninstall removes only resources proven owned by its receipts. Local uninstall
preserves the data root and non-secret config. Cloud teardown may retain an
inert non-secret audit journal. Neither operation is a hard-erasure promise.
Review retained data, snapshots, provider-side backups, credentials, and source
systems according to your own retention policy.
