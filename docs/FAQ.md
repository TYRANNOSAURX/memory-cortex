# Frequently asked questions

## Does Memory Cortex replace an agent's context window?

No. It retrieves a bounded set of relevant durable facts into the current
interaction. The model still has its normal context window, conversation, and
tool results.

## Does it work with Codex CLI?

Yes. Codex can use the full 14-tool MCP surface. The `codex-hybrid` local
profile can also reuse an existing Codex login for fact extraction while
keeping storage and embeddings local. Automatic prompt and session lifecycle
hooks are currently Claude Code-only.

## Do I need an LLM?

No. The `exact-only` profile provides deliberate memory and lexical search
without embeddings or extraction.

## Can it run fully offline?

Yes. Exact-only is fully local. The Ollama profile is also fully local after
the application and model files have been downloaded. Codex hybrid and remote
OpenAI-compatible endpoints are not offline profiles.

## Is Cloudflare required?

No. Cloudflare is an optional self-hosted deployment composition. Local mode
uses private SQLite and filesystem state with direct stdio MCP and no Memory
Cortex network listener.

## What leaves my machine?

That depends on the selected profile. Exact-only and local Ollama send nothing
to a model provider. Codex hybrid sends scrubbed extraction input to Codex.
OpenAI-compatible and Cloudflare profiles transmit only through the endpoints
and providers the operator configures. See the
[deployment table](../README.md#deployment-choices).

## Can I inspect and edit memories?

Yes. MCP tools and the macOS companion can search current facts, show
provenance and versions, promote review candidates, append a corrected version,
or retract a fact with a tombstone.

## Can I permanently erase a memory?

Not through the v1 append-only correction and retraction workflow. Retraction
removes a fact from active use but preserves audit history. Hard-erasure design
is a separate security and recovery problem and is not claimed.

## What is the difference between a space and an installation?

A space is a logical, immutable namespace inside an installation. One MCP
process binds to one space. Separate installations use separate configuration,
databases, and runtime receipts, which provides a stronger physical boundary
for contexts that must never share storage.

## Is the Mac app required?

No. Agents use Memory Cortex through MCP, and scheduled local maintenance runs
independently. The macOS app is an optional visual control plane for inspection,
review, correction, cleanup previews, sources, health, and privacy settings.

## How are credentials stored?

Local long-lived credentials use macOS Keychain or Linux Secret Service. Cloud
worker secrets use the deployment provider's encrypted secret facilities. A
Cloudflare provisioning token is entered through a masked prompt and retained
only in process memory for that provisioning operation. Credentials are not
part of a Memory Cortex backup.

## Are databases and backups encrypted by Memory Cortex?

No. Local SQLite, objects, and snapshots are protected by owner-only filesystem
permissions but are not application-level encrypted. Use full-disk encryption,
protect backup storage, and treat both as sensitive.

## Can I use a private connector without forking the public repository?

Yes. Keep the connector in a separate private package that depends on
`@memory-cortex/connector-sdk`, run the conformance suite, and register the
reviewed package explicitly. Secret values still belong in a credential vault,
not the private package repository.

## Are third-party connectors sandboxed?

No. They currently run as trusted same-user JavaScript in the connector host.
The SDK conformance kit checks behavior and compatibility; it is not a malware
sandbox or code-security review.

## Can I migrate from Cortex v4?

The repository includes a digest-gated archive importer and a separate
[cutover checklist](CUTOVER-CHECKLIST.md). Importing data is only one part of a
cutover: every writer, reader, hook, scheduler, source connector, compatibility
dependency, and credential must be inventoried and validated before the old
system is disabled.

## Is this production-ready?

The repository is a source preview. Source builds and extensive acceptance
evidence exist, but npm publication, notarized Mac distribution, the full
independent live-provider matrix, and general-availability support remain
separate release gates. Read the [publication checklist](PUBLICATION-CHECKLIST.md)
and current acceptance records before choosing a deployment.

## What can create external cost?

Cloudflare resources, model providers, OAuth providers, storage, network use,
and external connectors can have their own quotas and prices. Exact-only local
mode has no model-provider cost. Review the
[provider cost model](PROVIDER-COSTS.md) and the current provider pricing before
deploying cloud or remote-model profiles.
