# `@memory-cortex/mcp`

Transport-neutral JSON-RPC 2.0 and MCP tool handling for Memory Cortex.

The engine implements the MCP `2025-11-25` initialization lifecycle, ping,
paginated `tools/list`, and `tools/call`. It also negotiates `2025-06-18`
because this package does not advertise tasks or other behavior that differs
between those revisions.

The package also supplies transport library seams:

- newline-delimited local stdio framing with bounded lines, UTF-8 validation,
  backpressure, fixed-code stderr diagnostics, and graceful EOF; and
- a Web `Request`/`Response` Streamable HTTP handler with Origin validation,
  bounded bodies, strict content negotiation, server-minted bounded sessions,
  and DELETE termination; and
- a bounded local stdio-to-remote proxy that performs the Streamable HTTP
  initialization/session handshake, uses an injected non-serializable
  credential-header provider, supports JSON and bounded SSE responses, and
  never queues failed writes.

The HTTP handler does not offer a server-initiated SSE stream or resumability,
so valid GET requests receive `405 Method Not Allowed`. Deploy its in-memory
session owner inside one durable composition boundary; a stateless multi-isolate
Worker is not by itself a valid session owner.

The remote proxy uses `redirect: "manual"` and accepts a response only when its
final URL exactly matches the configured HTTPS endpoint. It does not implement
SSE replay or send `Last-Event-ID`; a disconnected or malformed stream fails
honestly. The concrete operating-system credential stores, durable local
proxy, and idempotent Codex/Claude Code registration live in the
`memory-cortex` CLI package.

The composition root must:

1. authenticate a principal and resolve one immutable `SpaceContext`;
2. construct every bound core service from that exact context;
3. create server-authored authority and provenance from the authenticated
   transport role, never from tool arguments or model output;
4. inject the provider-neutral `Hasher` used to replace raw invocation IDs
   with bounded opaque provenance identifiers; and
5. create a trusted invocation context out of band for each tool call.

Tool arguments never accept a space, principal, authority, capabilities, or
provenance. Interactive provenance is generated in the host after argument
validation. Session-miner submissions use their separately authenticated,
server-owned lower-authority role and cannot impersonate interactive
provenance. The engine never queues failed mutations.

Protocol references:

- <https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle>
- <https://modelcontextprotocol.io/specification/2025-11-25/server/tools>
- <https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/ping>
