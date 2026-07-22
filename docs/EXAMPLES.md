# Memory Cortex examples

These examples use synthetic names and values. Tool results are shortened for
readability; opaque IDs and timestamps will differ in a real installation.

Memory Cortex exposes one MCP server per space. The space, principal, and
authority are fixed by the server process, not selected in a tool call.

## Ask an agent in plain language

Most people do not need to compose JSON. In a registered Codex or Claude Code
session, start with a normal request:

```text
Remember that the synthetic deployment label for Project Finch is Copper Finch.
```

Then verify it:

```text
What is the deployment label for Project Finch? Include the source and whether
the memory is current.
```

The agent should use the explicit memory tools shown below. Exact tool-call
rendering varies by MCP client.

## Store a text memory

Use `memory.remember` for a deliberate string memory:

```json
{
  "entityId": "project:finch",
  "path": "/projects/finch/deployment/",
  "attribute": "label",
  "content": "Copper Finch",
  "confidence": 1
}
```

The returned `factId` is opaque. Keep it when the next operation needs to
address this exact fact.

## Store a typed fact

Use `memory.assert_fact` when the value should remain typed:

```json
{
  "entityId": "project:finch",
  "path": "/projects/finch/release/",
  "attribute": "approved",
  "value": {
    "type": "boolean",
    "value": false
  },
  "confidence": 1,
  "validAt": "2026-07-21T17:00:00Z"
}
```

Supported value types are `string`, `number`, `boolean`, and `json`.

## Search current memory

Use `memory.search` to find durable facts:

```json
{
  "query": "Project Finch deployment label",
  "limit": 10,
  "includeProvenance": true,
  "filters": {
    "entityIds": ["project:finch"]
  }
}
```

Memory Cortex keeps exact and semantic matches labeled separately. An
exact-only installation returns only exact results; that is expected.

## Inspect one fact

Use the `factId` returned by remember, assert, or search:

```json
{
  "factId": "<opaque-fact-id>"
}
```

Call `memory.get` for the current fact and `memory.provenance` for its bounded
lineage:

```json
{
  "factId": "<opaque-fact-id>"
}
```

The provenance result identifies the source, authority, revision lineage, and
the evidence available for that fact. It does not expose credentials.

## Correct a memory without erasing history

First search for and inspect the current fact. Then call `memory.update` with
its opaque ID:

```json
{
  "factId": "<opaque-current-fact-id>",
  "value": {
    "type": "string",
    "value": "Copper Finch Production"
  },
  "confidence": 1
}
```

The update supersedes the current version. The previous value remains in
provenance history instead of being edited in place.

## Stop agents from using a memory

Call `memory.retract` with a plain-language reason:

```json
{
  "factId": "<opaque-current-fact-id>",
  "reason": "The synthetic deployment was retired."
}
```

Retraction appends a tombstone. It is not hard deletion: prior values and
evidence remain available for audit and recovery.

## Review a lower-authority candidate

Connector and session-derived facts can wait for review. List the current
queue with `memory.pending`:

```json
{
  "limit": 20
}
```

After checking the candidate and its provenance, approve it with
`memory.promote`:

```json
{
  "factId": "<opaque-pending-fact-id>"
}
```

Promotion is an explicit trust decision. Do not promote a candidate merely
because it sounds plausible.

## Search indexed source material

`search.search` searches current source documents rather than curated memory:

```json
{
  "query": "Copper Finch rollout checklist",
  "limit": 10,
  "includeProvenance": true
}
```

Open one authoritative result with `search.open`:

```json
{
  "documentId": "<opaque-document-id>"
}
```

Find vector-only neighbors with `search.similar` when semantic indexing is
available:

```json
{
  "query": "release approval steps for Project Finch",
  "limit": 10
}
```

Use `search.index_status` with an empty object to inspect sanitized lexical and
vector index state:

```json
{}
```

## Check health

Call `memory.health` with an empty object:

```json
{}
```

Health output is evidence-based and sanitized. A healthy response proves the
selected space can read its current durable state; it is not a backup or
disaster-recovery certificate.

## A safe correction workflow

For any important change:

1. `memory.search` for the entity and attribute.
2. `memory.get` the current result.
3. `memory.provenance` when the source or authority matters.
4. `memory.update` the current `factId`, or `memory.retract` it with a reason.
5. Search again and verify the new current state.

Do not create a second fact when the intended operation is a correction. This
keeps one logical memory with an inspectable version history.

## Next references

- [Install from source](../INSTALL.md)
- [How Memory Cortex works](HOW-IT-WORKS.md)
- [MCP client setup](MCP-CLIENTS.md)
- [Local mode](LOCAL-MODE.md)
- [Security](../SECURITY.md)
