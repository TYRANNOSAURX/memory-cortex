# MCP client compatibility

Memory Cortex exposes the same space-bound MCP tools to Claude Code, Codex CLI,
Claude Desktop, Cursor, and any client that supports local stdio MCP servers.
This release installs automatic recall and capture hooks only for Claude Code.
Codex CLI also has a lifecycle-hook system, but Memory Cortex does not register
Codex hooks yet. Other clients can call the tools but do not receive automatic
Memory Cortex hook behavior.

## Capability matrix

| Client | Local stdio tools | Cloud through local proxy | Automatic registration | Memory Cortex hook integration |
| --- | --- | --- | --- | --- |
| Claude Code | Yes | Yes | Yes | Yes |
| Codex CLI | Yes | Yes | Yes | Not yet |
| Claude Desktop | Yes | Yes | Manual JSON | No |
| Cursor | Yes | Yes | Manual JSON | No |
| Generic MCP client | When it supports stdio | When it supports stdio | Manual | No |

One MCP process is bound to one opaque space. Register every desired space as a
separate server. Never add a space ID, credential, or provider token to tool
arguments or an `env` block.

## Get the registration

Choose `generic-mcp` during installation. The successful JSON result contains
one `manualMcpRegistrations` entry per space:

```sh
memory-cortex init local \
  --install-id personal \
  --profile exact-only \
  --space Personal \
  --client generic-mcp \
  --yes
```

Each entry has this shape, with installation-specific absolute paths:

```json
{
  "name": "memory-cortex-personal-space-1",
  "transport": "stdio",
  "command": "/absolute/path/to/node",
  "args": [
    "/absolute/path/to/memory-cortex-runtime.cjs",
    "mcp-proxy",
    "--install-id",
    "personal",
    "--space",
    "space-1"
  ]
}
```

Use the exact `command` and `args` array. Do not collapse them into a shell
string, replace the durable runtime path with an npm-cache path, or add secrets.

## Claude Desktop

In Claude Desktop, open **Settings → Developer → Edit Config**. On macOS the
file is `~/Library/Application Support/Claude/claude_desktop_config.json`.
Merge each registration under `mcpServers`, omitting the generic `transport`
field:

```json
{
  "mcpServers": {
    "memory-cortex-personal-space-1": {
      "command": "/absolute/path/to/node",
      "args": [
        "/absolute/path/to/memory-cortex-runtime.cjs",
        "mcp-proxy",
        "--install-id",
        "personal",
        "--space",
        "space-1"
      ]
    }
  }
}
```

Completely quit and reopen Claude Desktop. The MCP server indicator should list
the Memory Cortex tools. Claude Desktop does not run Claude Code hooks.

## Cursor

For global availability, merge the same stdio entry into
`~/.cursor/mcp.json`. For one project, use `.cursor/mcp.json` inside that
project instead:

```json
{
  "mcpServers": {
    "memory-cortex-personal-space-1": {
      "command": "/absolute/path/to/node",
      "args": [
        "/absolute/path/to/memory-cortex-runtime.cjs",
        "mcp-proxy",
        "--install-id",
        "personal",
        "--space",
        "space-1"
      ]
    }
  }
}
```

Restart Cursor, then inspect **Available Tools**. Cursor Agent CLI users can
also run `cursor-agent mcp list` and
`cursor-agent mcp list-tools memory-cortex-personal-space-1`. Cursor does not run Claude
Code hooks.

## Generic stdio clients

Configure a local stdio server using the emitted name, command, and argument
array. A compatible client must support MCP initialization, ping, `tools/list`,
and `tools/call`. Memory Cortex currently negotiates MCP `2025-11-25` and
`2025-06-18`; it does not advertise prompts, resources, tasks, server-initiated
SSE, or resumability.

Run the repository's reproducible client smoke after building:

```sh
corepack pnpm build
corepack pnpm test:mcp-clients
```

The smoke creates a temporary exact-only installation, renders the generic,
Claude Desktop, and Cursor configurations, launches each exact stdio command,
negotiates MCP, pings it, lists tools, calls `memory.health`, verifies identical
tool catalogs, and uninstalls the temporary runtime. It does not launch or take
control of a desktop application.

Official client references:

- [Codex lifecycle hooks](https://developers.openai.com/codex/hooks)
- [Connect Claude Desktop to local MCP servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers)
- [Cursor MCP configuration](https://docs.cursor.com/context/model-context-protocol)

## Troubleshooting

- `ENOENT`: the command or first runtime argument is not the absolute path
  emitted by the installer, or the installation was removed.
- Server absent after editing JSON: validate JSON syntax and fully restart the
  client.
- Tools appear but memory is empty: confirm the registration name maps to the
  intended space; spaces are intentionally isolated.
- No automatic context in Desktop/Cursor/Codex: expected in this release. Use
  `memory.search` explicitly; only the Claude Code hook path is installed.
- Provider or remote failure in cloud mode: run
  `memory-cortex doctor cloud --install-id INSTALL_ID`; the client-facing proxy
  does not silently fall back to another space or provider.
