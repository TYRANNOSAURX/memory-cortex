# Sixty-second local demo

This demo uses a packed candidate, a temporary home directory, synthetic text,
the exact-only profile, and generic MCP registration. It requires no model,
provider credential, cloud account, or network after the package is available.

## Prepare the reviewed artifact

```sh
corepack pnpm install --frozen-lockfile
mkdir -p dist-pack
corepack pnpm --filter memory-cortex pack --pack-destination ./dist-pack
export CLI_TARBALL="$PWD/dist-pack/memory-cortex-1.0.0.tgz"
export DEMO_HOME="$(mktemp -d)"
```

Before v1 metadata is frozen, substitute the actual candidate filename emitted
by `pnpm pack`. Do not use bare `npx memory-cortex` before public ownership and
package integrity are verified.

## Script

Narration and commands:

1. **0–10 seconds:** “Memory Cortex gives an MCP agent durable, isolated memory
   without requiring a model.”

   ```sh
   HOME="$DEMO_HOME" XDG_CONFIG_HOME="$DEMO_HOME/.config" \
     npx --yes --package "$CLI_TARBALL" memory-cortex init local \
     --install-id demo --profile exact-only --space Demo \
     --client generic-mcp --yes
   ```

2. **10–20 seconds:** “The installer prints an exact stdio registration. I add
   it to the MCP client and reload the client.”

3. **20–40 seconds:** In that MCP client, send:

   ```text
   Remember that the synthetic deployment label is Copper Finch.
   What is the synthetic deployment label?
   ```

4. **40–50 seconds:** “The answer includes provenance, and this process is
   bound to one immutable space; tools cannot choose another space.”

5. **50–60 seconds:**

   ```sh
   HOME="$DEMO_HOME" XDG_CONFIG_HOME="$DEMO_HOME/.config" \
     npx --yes --package "$CLI_TARBALL" memory-cortex verify local \
     --install-id demo
   ```

   “Verify checks the pinned runtime, data, client registration, and required
   provider state. Exact-only has no model or network dependency.”

## Cleanup

```sh
HOME="$DEMO_HOME" XDG_CONFIG_HOME="$DEMO_HOME/.config" \
  npx --yes --package "$CLI_TARBALL" memory-cortex uninstall local \
  --install-id demo --yes
rm -rf "$DEMO_HOME"
```

The final `rm` removes only the explicitly created temporary demo root. Never
use this cleanup pattern with a real home directory or real installation.

## Reproducibility record

Record the package SHA-256, Node version, OS/architecture, elapsed time through
first MCP retrieval, verify JSON, and uninstall result. A successful scripted
package smoke is not a substitute for an independent person following the
README from a clean supported machine.
