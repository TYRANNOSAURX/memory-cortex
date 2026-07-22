# Phase 3.3 MCP client acceptance

Date: 2026-07-19

Result: **passed for documented protocol and configuration behavior**.

Memory Cortex now documents exact stdio registration for Claude Desktop,
Cursor, and a generic MCP client in [`docs/MCP-CLIENTS.md`](../MCP-CLIENTS.md).
Claude Code is documented separately because it can use both MCP tools and the
Memory Cortex lifecycle hooks. No hook behavior is implied for clients that do
not implement Claude Code hooks.

## Automated evidence

The root `test:mcp-clients` acceptance script launches the built candidate CLI runtime
over stdio and tests the same server through three client profiles:

- generic MCP;
- Claude Desktop configuration; and
- Cursor configuration.

Each profile performs MCP initialization with protocol `2025-11-25`, ping,
paginated `tools/list`, and a `memory.health` call. The three profiles expose
the same 14 tools. The deterministic result was:

```json
{
  "protocol": "2025-11-25",
  "tools": 14,
  "genericMcp": "passed",
  "claudeDesktopConfig": "passed",
  "cursorConfig": "passed",
  "claudeCodeHooks": "separate-capability"
}
```

The gate runs in root CI as `pnpm test:mcp-clients`.

## Capability boundary

| Client | MCP tools | Automatic lifecycle hooks |
| --- | --- | --- |
| Claude Code | Yes | Yes, after explicit hook registration |
| Claude Desktop | Yes | No claim |
| Cursor | Yes | No claim |
| Generic stdio MCP client | Yes | No claim |
| Codex CLI | Yes through generic MCP configuration | No claim |

The smoke suite proves protocol framing, schema discovery, configuration shape,
and a real tool round-trip against the candidate runtime. It does not claim
that future client releases will preserve their configuration UI or file
locations; the guide includes a protocol-level troubleshooting path for that
reason.

## Acceptance decision

Every documented Phase 3.3 profile has a reproducible smoke test, and the hook
limitation is explicit. Phase 3.3 is accepted.
