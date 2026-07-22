# Install Memory Cortex from source

Memory Cortex is currently a **source preview**. There is no verified npm
package or notarized Mac download yet. Build the CLI and optional macOS app from
the same reviewed Git revision so the durable runtime and app bridge stay on
the same protocol version.

## Choose a setup

| Goal                                               | Profile             | Model behavior                                                                  |
| -------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------- |
| Local Memory Cortex inference, simplest start      | `exact-only`        | No model inference in Memory Cortex                                             |
| Local Memory Cortex semantic search and extraction | `ollama-local`      | Ollama runs both models on this Mac                                             |
| Local storage with Codex extraction                | `codex-hybrid`      | Local embeddings; scrubbed extraction input goes to the signed-in Codex service |
| Bring your own compatible endpoints                | `openai-compatible` | Data boundary depends on the endpoints you configure                            |

Start with `exact-only` unless you already know you need semantic search. A
profile can be selected during installation; model-backed profiles require the
documented prerequisites before verification can pass.

These profiles describe Memory Cortex's own inference path. A connected MCP
client has a separate boundary and may send prompts, tool calls, and returned
memory content to its hosted provider.

## Requirements

- macOS or Linux for the CLI
- macOS 14 or newer on Apple silicon for the native app source build
- Node.js `>=22.13.0 <23`
- Corepack and pnpm `10.32.1`
- Xcode command-line tools with Swift 6 for the native app

Verify the toolchain:

```sh
node --version
corepack pnpm --version
swift --version
```

## 1. Build one reviewed source artifact

From the repository root:

```sh
corepack enable
corepack pnpm install --frozen-lockfile
corepack pnpm build
mkdir -p dist-pack
corepack pnpm --filter memory-cortex pack --pack-destination ./dist-pack
export CLI_TARBALL="$PWD/dist-pack/memory-cortex-1.0.0.tgz"
shasum -a 256 "$CLI_TARBALL"
```

Keep the printed checksum with the revision you reviewed. Until npm publication
is independently verified, use this packed artifact rather than a bare
`npx memory-cortex` command.

## 2. Create a local installation

The following command creates one durable personal installation and registers
Codex and Claude Code when those clients are present:

```sh
npx --yes --package "$CLI_TARBALL" memory-cortex init local \
  --install-id personal \
  --profile exact-only \
  --space Personal \
  --client codex \
  --client claude-code \
  --yes
```

For a separate work confidentiality boundary, create a second installation
with its own data root and permanently bound client registration:

```sh
npx --yes --package "$CLI_TARBALL" memory-cortex init local \
  --install-id work \
  --profile exact-only \
  --space Work \
  --client codex \
  --client claude-code \
  --yes
```

Multiple spaces inside one installation provide logical separation within the
same local-user trust boundary. Use separate installations when content must
not share that boundary.

Omit `--client` to let the installer detect supported local clients. Use
`--client generic-mcp` when you want the exact stdio registration printed for
Claude Desktop, Cursor, or another MCP client.

## 3. Verify before use

```sh
npx --yes --package "$CLI_TARBALL" memory-cortex verify local \
  --install-id personal
npx --yes --package "$CLI_TARBALL" memory-cortex doctor local \
  --install-id personal
```

Completely restart each registered MCP client. It should show one Memory Cortex
server per space. Each server process is permanently bound to that space; a
tool call cannot select another one.

Try the explicit tool path in your agent:

```text
Remember that my synthetic deployment label is Copper Finch.
What is my synthetic deployment label, and where did that memory come from?
```

See [examples](docs/EXAMPLES.md) for typed facts, updates, retractions,
provenance, review, and source search.

## 4. Optional model-backed profiles

### Ollama local

Install Ollama, then:

```sh
ollama pull embeddinggemma:latest
ollama pull qwen3.5:4b
npx --yes --package "$CLI_TARBALL" memory-cortex init local \
  --install-id personal \
  --profile ollama-local \
  --space Personal \
  --yes
```

After the software and model downloads, Memory Cortex uses loopback Ollama and
does not send its embedding or extraction input to a hosted model. A connected
MCP client still has its own provider boundary.

### Codex hybrid

```sh
ollama pull embeddinggemma:latest
codex login status
npx --yes --package "$CLI_TARBALL" memory-cortex init local \
  --install-id personal \
  --profile codex-hybrid \
  --space Personal \
  --yes
```

Canonical storage and embeddings remain local. Scrubbed extraction input is
sent through the existing Codex login, so this profile is not offline.

For compatible endpoints and credentials, follow the
[OpenAI-compatible section of Local mode](docs/LOCAL-MODE.md#openai-compatible--bring-your-own). Secret values
belong in the OS credential vault, never in the repository or MCP registration.

## 5. Build and install the macOS companion

The app is a control plane for an existing local installation. Build it from
the same checkout and revision used for the CLI artifact:

```sh
cd apps/macos/MemoryCortex
./script/build-app.sh
./script/verify-app.sh
./script/install-app.sh
open "$HOME/Applications/Memory Cortex.app"
```

Use `./script/install-app.sh --replace` for a later source build. The source
app is ad-hoc signed for local testing; it is not a notarized public download.

The application bundle contains a bridge engine for the GUI. MCP clients use
the separate durable runtime installed in step 2. Update both from the same
release revision; replacing only the app does not update MCP registrations or
the durable runtime.

## 6. Back up before any update

The destination must be an absolute path that does not already exist:

```sh
npx --yes --package "$CLI_TARBALL" memory-cortex backup local \
  --install-id personal \
  --to "$HOME/MemoryCortexBackups/personal-$(date +%Y%m%d-%H%M%S)"
```

Backups contain memory and source metadata. Protect them as private data. They
do not contain Keychain or Secret Service values.

## 7. Update from a reviewed revision

1. Build and scan a new CLI tarball without touching the live installation.
2. Create and verify a fresh backup.
3. Run the new artifact's supported update path.
4. Build, verify, and replace the Mac app from the same revision.
5. Restart MCP clients and run `verify` and `doctor` again.

```sh
npx --yes --package "$NEW_CLI_TARBALL" memory-cortex update local \
  --install-id personal

cd apps/macos/MemoryCortex
./script/build-app.sh
./script/install-app.sh --replace

npx --yes --package "$NEW_CLI_TARBALL" memory-cortex verify local \
  --install-id personal
```

Never point a live MCP registration at a Git checkout and treat `git pull` as
an update mechanism.

## 8. Uninstall

Remove owned runtime files, registrations, hooks, and scheduler state while
preserving the installation config and memory data:

```sh
npx --yes --package "$CLI_TARBALL" memory-cortex uninstall local \
  --install-id personal \
  --yes
```

Quit the Mac app, then move `$HOME/Applications/Memory Cortex.app` to Trash.
This is not privacy erasure. Retained ledgers, source files, search copies,
backups, and provider-side data have separate lifecycles; review
[Backup and restore](docs/BACKUP-RESTORE.md) and
[Security](SECURITY.md) before removing data.

## Next references

- [How it works](docs/HOW-IT-WORKS.md)
- [MCP clients](docs/MCP-CLIENTS.md)
- [Local mode reference](docs/LOCAL-MODE.md)
- [Operations](docs/OPERATIONS.md)
- [Troubleshooting](docs/TROUBLESHOOTING.md)
- [Deployment and private-data separation](docs/DEPLOYMENT-OPERATING-MODEL.md)
