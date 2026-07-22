# Native App Bridge

`@memory-cortex/native-app-bridge` is the private control plane between the
Memory Cortex macOS application and installed local Memory Cortex data. The app
supervises its bundled Node and CLI payload, invoking its logical
`memory-cortex app-bridge` command against the selected installed configuration
and data root. It does not execute the durable runtime binary stored by the CLI
installer. The child exchanges bounded, versioned NDJSON over stdin/stdout.
There is no TCP listener, public API, MCP surface change, or direct database
access from Swift.

The bridge exposes only space-bound application services. It lets the app show
truthful runtime health and ledger activity, browse and inspect memories, review
pending facts, perform versioned single-fact mutations, and preview bounded data
hygiene proposals. Every mutation still goes through the append-only ledger.

See [PROTOCOL.md](./PROTOCOL.md) for the version 1 contract. Machine-readable
golden fixtures are in [`test/fixtures/protocol-v1`](./test/fixtures/protocol-v1).
