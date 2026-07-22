# Troubleshooting and doctor guide

Start with the fixed-output diagnostic, preserve its JSON, and avoid hand
editing lifecycle state:

```sh
memory-cortex doctor local --install-id INSTALL_ID
memory-cortex doctor --config ./memory-cortex.json
```

Then run `verify` to turn degraded/unavailable checks into a failing command.
Raw provider errors are intentionally hidden; a stable code is safer to share
than a response body that may contain identifiers or content.

## Common local failures

| Code or symptom | Meaning and action |
| --- | --- |
| `provider-auth-unavailable` | Native vault access or credential shape failed. For an existing OpenAI-compatible install, rerun the masked `init local --reenter-provider-auth` flow. A shape-valid key can still be rejected online. |
| `credential-unavailable` | Keychain/Secret Service or its bounded helper is unavailable. Restore the OS vault prerequisite; never add a plaintext fallback. |
| `durable-runtime-drift` | The pinned owned runtime no longer matches its receipt. Preserve data, run `repair local`, then verify. |
| `clients-drift` | An owned MCP client registration changed or disappeared. Run `repair local`, then reload the client. |
| `scheduler-drift` | The owned launchd/systemd task is absent or changed. Run `repair local`; inspect the fixed diagnostic files if it remains degraded. |
| `model-unavailable` | The selected loopback model service or model is absent. Start Ollama and confirm the exact configured model names. Do not silently switch models. |
| `state-invalid` | Strict config, lifecycle, or activation state validation failed. Preserve the artifacts and report it; do not delete or edit state to force progress. |
| `verification-failed` | At least one required doctor check is not healthy. Fix the named prerequisite, then run repair and verify. |

## Folder connector pauses

| Code or symptom | Meaning and action |
| --- | --- |
| source missing or unexpectedly empty | Restore the approved root or inspect the sanitized changes proposal. Missing access is not deletion evidence. |
| delete/rewrite breaker | Run `folder local changes`, review counts/fractions and requested samples, then approve the current digest once if correct. |
| approval drift | The source changed after preview. Generate and review a new proposal; do not reuse the old digest. |
| retired connector ID | Retirement is install-global and permanent. Configure a replacement with a new ID after a new preview/approval. |

## Restore failures

| Code | Meaning and action |
| --- | --- |
| `restore-consent-required` | Run activation preview without `--yes`, review the complete binding, then repeat with its digest and `--yes`. |
| `restore-consent-drift` | Snapshot identity, recovered config, or target changed. Generate a fresh preview. |
| `snapshot-recovery-unavailable` | The snapshot can restore inactive but lacks the metadata needed to reconstruct a lost install. |
| target not empty | Restore is deliberately non-destructive. Select a new empty target. |
| integrity/catalog failure | Stop. Preserve the snapshot and use another verified recovery point; do not remove manifest checks. |

An interrupted activation keeps its private journal and owned target. Fix the
reported prerequisite and repeat the exact approved command; do not create an
unrelated target or edit the journal.

## Cloud failures

- Confirm Zero Trust was initialized in the same account as the zone and the
  configured custom hostname.
- Confirm the temporary provisioning token has the exact account-scoped edit
  permissions listed in the CLI guide, including Worker custom domains.
- A read-only API probe does not prove mutation permission; use the installer's
  journaled operation and retain its fixed error code.
- Provider convergence can make initial verification retryable. Use `repair`
  only after the prerequisite exists; receipts keep the operation resumable.
- A connector `reauth-required` state is not a source deletion. Restore consent
  or permissions before polling again.
- Cloud `restore` verifies in scratch storage. It does not replace active data.

## MCP client does not show tools

1. Run `verify` and inspect the `registered-clients` check.
2. Reload the client after registration changes.
3. For Claude Desktop, Cursor, or generic MCP, copy the exact manual stdio
   registration emitted by install; see [MCP-CLIENTS.md](MCP-CLIENTS.md).
4. Confirm the command is absolute and arguments remain an array, not a shell
   string.
5. Do not expect Claude Code lifecycle hooks in Codex, Claude Desktop, Cursor,
   or a generic MCP client.

## Safe issue report

Include only package/Node/OS versions, mode/profile, fixed doctor/support-bundle
codes, the exact command, and a synthetic reproduction. Exclude real memory,
provider responses, paths, hostnames, account IDs, display names, email
addresses, database files, backups, and credentials.
