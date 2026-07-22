# `@memory-cortex/adapters-os-credentials`

Persistent credential adapters for the local Memory Cortex runtime.

- macOS uses the login Keychain through `security`.
- Linux uses Secret Service through `secret-tool`.
- Other platforms fail closed.
- `OsCredentialSecretStore` binds the runtime-neutral `SecretStore` contract to
  opaque, space- and `SecretRef`-scoped operating-system credential keys.

Secret values are passed only through child-process stdin. They never appear in
command arguments, derived account keys, logs, or error messages. The package
does not provide a plaintext-file fallback.
