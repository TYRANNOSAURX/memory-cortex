# `@memory-cortex/adapters-codex-cli`

This package is a first-class `FactExtractor` backed by a user's existing Codex CLI login. It runs `codex exec` non-interactively and is intended for the `codex-hybrid` deployment profile:

- Codex CLI performs fact extraction on the user's machine using their Codex/ChatGPT subscription.
- Cloudflare (or another configured provider) supplies embeddings and durable storage.
- If the local sidecar or Codex login is unavailable, extraction remains pending; Memory Cortex exact/lexical search still works.

This package does **not** provide embeddings, does not call the OpenAI API directly, and does not accept or manage API keys. Callers must provide an explicit public model slug; the adapter intentionally has no hard-coded private model.

## Usage

```ts
import { CodexCliFactExtractor } from "@memory-cortex/adapters-codex-cli";

const extractor = new CodexCliFactExtractor({
  model: process.env.CORTEX_CODEX_MODEL!,
  reasoningEffort: "low",
});

const health = await extractor.checkHealth();
// health exposes only booleans and fixed provider/model identity.

const result = await extractor.extract(input, { signal });
```

`checkHealth()` executes `codex login status`. It does not return CLI output, auth mode, token data, paths, or raw errors.

## Process and data boundary

Each extraction:

1. creates a mode `0700` temporary working directory;
2. links the existing mode `0600` Codex `auth.json` into a private, per-run `CODEX_HOME` without copying the credential;
3. creates a mode `0600` Codex config, schema, and result files;
4. sends the prompt through bounded stdin (source text is never an argv value or durable input file);
5. spawns the configured binary directly with an argv array and `shell: false`;
6. bounds stdin, stdout, stderr, result-file size, wall time, termination grace, and total process lifetime;
7. permits model output containing only strict `{ fact, confidence, evidence }` candidates, rejects every extra field, and enforces fact-count, value, field, and exact-evidence bounds locally;
8. constructs model identity from adapter configuration, provenance from trusted `ExtractionInput`, and an empty warning list, then validates and deep-freezes the canonical result with `ExtractionResultSchema`; and
9. verifies the auth link was not replaced and recursively removes the temporary directory in `finally`.

The adapter passes only a small environment allowlist needed for executable discovery, `CODEX_HOME`/home-based auth discovery, locale, temporary files, OS startup, and TLS certificate lookup. It does not inherit API keys, provider endpoint overrides, proxy variables, or unrelated application secrets.

## Isolation and residual scope

The invocation uses documented Codex controls and fails closed on config drift:

- `--strict-config`, `--ephemeral`, `--ignore-rules`, and `--skip-git-repo-check`;
- a generated named permission profile that denies `:root`, reopens only Codex's `:minimal` runtime paths, the one private extraction directory, and the exact resolved `auth.json` target;
- public network access for subscription-backed inference, with local/private targets and Unix sockets left closed by the permission-profile defaults;
- non-persistent history and disabled telemetry export;
- disabled shell, shell snapshot, unified exec, web search, apps, hooks, multi-agent, goals, memories, remote plugins, network proxy, skill dependency installation, analytics, update checks, and feedback;
- zero project-instruction bytes and no project-document fallback names; and
- an isolated non-repository working directory with no project source files.

The generated permission profile is the enforcement boundary for built-in filesystem tools too. For example, if a model attempts `view_image` with an arbitrary absolute user path, the Codex tool router receives an OS `Operation not permitted`/`Permission denied` error. On macOS Codex enforces profiles with Seatbelt; on Linux and WSL it uses bubblewrap/seccomp and refuses policies the host cannot enforce instead of silently running them unsandboxed.

The adapter itself persists no transcript. `--ephemeral` prevents Codex rollout persistence and `history.persistence="none"` disables history persistence. Existing Codex authentication remains at its original path; this package links it for the duration of one extraction but neither reads nor copies it.

Residual boundary: the Codex executable and the remote Codex service remain trusted processors. Provider-side retention is governed by the user's OpenAI/ChatGPT plan and policies. The permission profile intentionally allows the platform's documented `:minimal` runtime paths and public network destinations; it does not grant user-home or workspace reads. A Codex release that no longer recognizes this profile or another generated config field is rejected by `--strict-config`.

The default unit suite uses a fake process runner and never performs inference. A maintainer with an existing Codex subscription login can run the explicit adversarial OS-enforcement proof:

```sh
pnpm --filter @memory-cortex/adapters-codex-cli test:live-isolation
```

That test creates a valid image outside the extraction root, forces an actual `view_image` call to its absolute path, and requires the OS denial before it passes.

## Official references

- [Non-interactive mode](https://developers.openai.com/codex/noninteractive)
- [Codex CLI reference (`codex exec` and `codex login status`)](https://developers.openai.com/codex/cli/reference)
- [Codex configuration reference](https://developers.openai.com/codex/config-reference)
- [Codex permission profiles](https://learn.chatgpt.com/docs/permissions)
- [Structured Outputs supported-schema subset](https://developers.openai.com/api/docs/guides/structured-outputs#supported-schemas)

The normal unit suite does not run real inference. The opt-in live isolation test does, but it never changes persistent user Codex configuration or authentication.
