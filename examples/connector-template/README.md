# Example notes connector

This is a copyable connector package that imports only the public
`@memory-cortex/connector-sdk` entry points. Its synthetic change feed shows
stable connector-type versus installation identity, settings validation,
deterministic checkpoints, incremental polling, explicit deletes, cancellation,
and mock-host recovery after a crash between event application and checkpoint
commit.

From a standalone copy of this directory:

```sh
npm install
npm test
npm pack --dry-run
```

Replace the synthetic `changes` setting with a provider client, keep every page
deterministic until its checkpoint commits, and map provider failures to
`SourceConnectorError`. Never infer deletion from an incomplete listing or a
permission failure.
