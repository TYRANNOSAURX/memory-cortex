# Legacy MCP read-only bridge

The legacy read-only bridge keeps old Cortex v4 lookup semantics available for
a short, explicit migration window without leaving the legacy mutation surface
open. It supervises an operator-supplied stdio MCP command and exposes exactly
these legacy tool names:

- `get`
- `search`
- `recall`
- `list`
- `query_provenance`
- `pending`
- `health`

Every other `tools/call`, including `remember`, `update_memory`, `assert_fact`,
`retract_fact`, `pin`, `unpin`, and `promote`, is rejected inside the bridge and
never reaches the upstream process. `tools/list` responses are filtered to the
same allowlist. Initialize, ping, notifications, server requests, and JSON-RPC
responses continue through the stdio connection.

This is a compatibility window, not a transparent conversion layer. The new
install-aware MCP servers remain the write authority. Remove the bridge after
clients no longer depend on legacy numeric IDs, generated renders, or legacy
response shapes.

## Run it

The upstream executable must be an absolute path and appears after the required
`--` separator:

```sh
memory-cortex legacy-readonly-bridge -- \
  /absolute/path/to/node \
  /absolute/path/to/legacy-cli.js \
  mcp-proxy memory
```

The bridge accepts no credential flags and writes no config or receipt. The
upstream command must obtain its own credentials from its existing secure
store. Never put a token, password, API key, or credential value in the command
arguments.

The child receives only a small operational environment by default, including
`HOME`, `PATH`, locale, temporary-directory, XDG, and required Windows process
variables. A non-secret selector can be inherited by name:

```sh
CORTEX_REALM=source-b \
memory-cortex legacy-readonly-bridge \
  --inherit-env CORTEX_REALM \
  -- /absolute/path/to/node /absolute/path/to/legacy-cli.js mcp-proxy memory
```

`--inherit-env` reads the value from the bridge process environment; it never
copies the value into argv. Credential-shaped environment names are refused.
Do not use this option for secrets.

For an MCP client, use the same argument vector in its stdio server entry. For
example, with an installed CLI executable:

```json
{
  "mcpServers": {
    "memory-legacy-readonly": {
      "command": "/absolute/path/to/memory-cortex",
      "args": [
        "legacy-readonly-bridge",
        "--inherit-env",
        "CORTEX_REALM",
        "--",
        "/absolute/path/to/node",
        "/absolute/path/to/legacy-cli.js",
        "mcp-proxy",
        "memory"
      ],
      "env": {
        "CORTEX_REALM": "source-b"
      }
    }
  }
}
```

The realm selector in this example is routing metadata, not a credential.

## Safety boundary

- The child is spawned directly with `shell: false`; shell interpolation is not
  used.
- Stdio is bounded, UTF-8 NDJSON. Oversized, malformed, duplicate
  `tools/list` correlation, or invalid JSON-RPC frames fail closed.
- Upstream stderr and message payloads are never copied into diagnostics. Only
  fixed diagnostic codes are emitted.
- A failed child start, unexpected exit, nonzero exit, protocol error, or exit
  timeout ends the bridge with a failure status.
- Read-only does not mean non-confidential. The allowed tools can return memory
  content, so register this server only with clients allowed to read that realm.
- The bridge does not alter, register, stop, or delete either the legacy source
  or the new Memory Cortex installation.

Stop all legacy writers independently before declaring the new installation the
sole write authority. Keep the original archives and source service as rollback
evidence until the compatibility window is formally closed.
