import { createSpaceContext, type SecretRef } from "@memory-cortex/contracts";
import {
  runConformanceSuite,
  secretStoreConformance,
} from "@memory-cortex/conformance";
import { describe, expect, it } from "vitest";

import {
  CredentialUnavailableError,
  LinuxSecretServiceCredentialStore,
  MacOsKeychainCredentialStore,
  NodeChildProcessRunner,
  OsCredentialSecretStore,
  createPlatformCredentialStore,
  deriveSecretCredentialKey,
  type ChildProcessRequest,
  type ChildProcessResult,
  type ChildProcessRunner,
  type PersistentCredentialPort,
} from "../src/index.js";

class CapturingRunner implements ChildProcessRunner {
  readonly requests: ChildProcessRequest[] = [];
  readonly observedStdin: Uint8Array[] = [];
  output = new Uint8Array();
  errorOutput = new Uint8Array();
  exitCode = 0;
  truncated = false;
  fail = false;
  missingKeychainAccounts = false;

  async run(request: ChildProcessRequest): Promise<ChildProcessResult> {
    if (this.fail) throw new Error("synthetic-private-error");
    this.requests.push(request);
    if (request.stdin !== undefined)
      this.observedStdin.push(Uint8Array.from(request.stdin));
    if (
      this.missingKeychainAccounts &&
      request.command === "/usr/bin/security" &&
      request.args[0] === "find-generic-password"
    ) {
      return {
        exitCode: 44,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
      };
    }
    return {
      exitCode: this.exitCode,
      stdout: this.output,
      stderr: this.errorOutput,
      stdoutTruncated: this.truncated,
    };
  }
}

class KeychainMemoryRunner implements ChildProcessRunner {
  readonly values = new Map<string, Uint8Array>();
  readonly requests: ChildProcessRequest[] = [];

  async run(request: ChildProcessRequest): Promise<ChildProcessResult> {
    this.requests.push(request);
    const account = request.args[request.args.indexOf("-a") + 1];
    if (account === undefined) return result(1);
    if (request.args[0] === "add-generic-password") {
      const input = request.stdin ?? new Uint8Array();
      const newline = input.indexOf(10);
      if (newline < 1) return result(1);
      this.values.set(account, input.slice(0, newline));
      return result(0);
    }
    if (request.args[0] === "find-generic-password") {
      const value = this.values.get(account);
      if (value === undefined) return result(44);
      return result(0, withNewline(value));
    }
    if (request.args[0] === "delete-generic-password")
      return result(this.values.delete(account) ? 0 : 44);
    return result(1);
  }
}

class MemoryCredentialPort implements PersistentCredentialPort {
  readonly values = new Map<string, Uint8Array>();
  readonly keys: string[] = [];

  async put(key: string, value: Uint8Array): Promise<void> {
    this.keys.push(key);
    this.values.set(key, Uint8Array.from(value));
  }

  async get(key: string): Promise<Uint8Array> {
    this.keys.push(key);
    const value = this.values.get(key);
    if (value === undefined) throw new CredentialUnavailableError();
    return Uint8Array.from(value);
  }

  async delete(key: string): Promise<void> {
    this.keys.push(key);
    this.values.delete(key);
  }
}

describe("native operating-system credential stores", () => {
  it("passes secret bytes only through child stdin", async () => {
    const canary = "credential-canary-never-argv";
    for (const [Store, expected] of [
      [MacOsKeychainCredentialStore, `${canary}\n${canary}\n`],
      [LinuxSecretServiceCredentialStore, canary],
    ] as const) {
      const runner = new CapturingRunner();
      runner.missingKeychainAccounts = Store === MacOsKeychainCredentialStore;
      const store = new Store(runner);
      const input = new TextEncoder().encode(canary);
      await store.put("install.test.access", input);
      expect(new TextDecoder().decode(runner.observedStdin[0])).toBe(expected);
      expect(
        JSON.stringify(
          runner.requests.map(({ command, args }) => ({ command, args })),
        ),
      ).not.toContain(canary);
      expect(new Set(runner.requests.map(({ command }) => command))).toEqual(
        new Set([
          Store === MacOsKeychainCredentialStore
            ? "/usr/bin/security"
            : "/usr/bin/secret-tool",
        ]),
      );
      expect(
        runner.requests
          .find((request) => request.stdin !== undefined)
          ?.stdin?.every((byte) => byte === 0),
      ).toBe(true);
    }
  });

  it("round-trips chunked Keychain values without putting them in argv", async () => {
    const runner = new KeychainMemoryRunner();
    const store = new MacOsKeychainCredentialStore(runner);
    const value = new Uint8Array(513).fill(65);
    await store.put("install.test.large", value);
    await expect(store.get("install.test.large")).resolves.toEqual(value);
    expect(
      runner.requests.every((request) =>
        request.args.every((argument) => !argument.includes("QUFBQUFB")),
      ),
    ).toBe(true);
    await store.delete("install.test.large");
    await expect(store.get("install.test.large")).rejects.toBeInstanceOf(
      CredentialUnavailableError,
    );
  });

  it("removes the old chunk representation when rotating to a direct value", async () => {
    const runner = new KeychainMemoryRunner();
    const store = new MacOsKeychainCredentialStore(runner);
    const key = "install.test.rotate";
    const oldValue = new Uint8Array(513).fill(65);
    const newValue = new TextEncoder().encode("replacement-secret");

    await store.put(key, oldValue);
    expect(runner.values.size).toBeGreaterThan(1);
    await store.put(key, newValue);

    expect([...runner.values.keys()]).toEqual([key]);
    await expect(store.get(key)).resolves.toEqual(newValue);
    runner.values.delete(key);
    await expect(store.get(key)).rejects.toBeInstanceOf(
      CredentialUnavailableError,
    );
  });

  it("uses fixed errors and wipes captured command output", async () => {
    const runner = new CapturingRunner();
    runner.fail = true;
    const unavailable = await captureError(() =>
      new MacOsKeychainCredentialStore(runner).get("install.test.access"),
    );
    expect(unavailable).toMatchObject({
      code: "credential-unavailable",
      message: "The process-local credential is unavailable",
    });
    expect(unavailable).not.toHaveProperty("cause");

    runner.fail = false;
    runner.output = new TextEncoder().encode("stored-secret-value\n");
    const secret = await new MacOsKeychainCredentialStore(runner).get(
      "install.test.access",
    );
    expect(new TextDecoder().decode(secret)).toBe("stored-secret-value");
    expect(runner.output.every((byte) => byte === 0)).toBe(true);
    secret.fill(0);
  });

  it("distinguishes a confirmed missing credential from a backend failure", async () => {
    const macRunner = new CapturingRunner();
    macRunner.missingKeychainAccounts = true;
    await expect(
      new MacOsKeychainCredentialStore(macRunner).getOptional(
        "install.test.missing",
      ),
    ).resolves.toBeNull();

    const linuxRunner = new CapturingRunner();
    linuxRunner.exitCode = 1;
    await expect(
      new LinuxSecretServiceCredentialStore(linuxRunner).getOptional(
        "install.test.missing",
      ),
    ).resolves.toBeNull();
    linuxRunner.errorOutput = new TextEncoder().encode("backend unavailable");
    await expect(
      new LinuxSecretServiceCredentialStore(linuxRunner).getOptional(
        "install.test.failed",
      ),
    ).rejects.toBeInstanceOf(CredentialUnavailableError);
    expect(linuxRunner.errorOutput.every((byte) => byte === 0)).toBe(true);
  });

  it("fails closed on bounded-output overflow and unsupported platforms", async () => {
    const runner = new CapturingRunner();
    runner.output = new TextEncoder().encode("private-output-value");
    runner.errorOutput = new TextEncoder().encode("private-error-value");
    runner.truncated = true;
    await expect(
      new LinuxSecretServiceCredentialStore(runner).get("install.test.access"),
    ).rejects.toBeInstanceOf(CredentialUnavailableError);
    expect(runner.output.every((byte) => byte === 0)).toBe(true);
    expect(runner.errorOutput.every((byte) => byte === 0)).toBe(true);

    await expect(async () =>
      createPlatformCredentialStore("win32", runner),
    ).rejects.toBeInstanceOf(CredentialUnavailableError);
    expect(runner.requests).toHaveLength(1);
  });

  it("preserves Secret Service's exact transport boundary", async () => {
    const runner = new CapturingRunner();
    const store = new LinuxSecretServiceCredentialStore(runner);
    await expect(store.put("maximum", new Uint8Array(8_191).fill(65))).resolves
      .toBeUndefined;
    await expect(
      store.put("too-large", new Uint8Array(8_192).fill(65)),
    ).rejects.toBeInstanceOf(CredentialUnavailableError);
    expect(runner.requests).toHaveLength(1);
  });

  it("runs commands with exact private stdin through the real process runner", async () => {
    const runner = new NodeChildProcessRunner();
    const resultValue = await runner.run({
      command: process.execPath,
      args: [
        "-e",
        "const c=[];process.stdin.on('data',x=>c.push(x));process.stdin.on('end',()=>process.stdout.write(Buffer.concat(c).toString('base64')))",
      ],
      stdin: new TextEncoder().encode("exact-private-stdin"),
    });
    expect(new TextDecoder().decode(resultValue.stdout)).toBe(
      Buffer.from("exact-private-stdin").toString("base64"),
    );
    resultValue.stdout.fill(0);
    resultValue.stderr?.fill(0);
  });

  it("bounds hung commands with a fixed output-free failure", async () => {
    const stdoutCanary = "captured-private-stdout";
    const stderrCanary = "captured-private-stderr";
    const runner = new NodeChildProcessRunner({ timeoutMs: 100 });
    const startedAt = Date.now();
    const unavailable = await captureError(() =>
      runner.run({
        command: process.execPath,
        args: [
          "-e",
          `process.stdout.write(${JSON.stringify(stdoutCanary)});process.stderr.write(${JSON.stringify(stderrCanary)});setInterval(()=>undefined,1_000)`,
        ],
      }),
    );

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(unavailable).toMatchObject({
      code: "credential-unavailable",
      message: "The process-local credential is unavailable",
    });
    expect(unavailable).not.toHaveProperty("cause");
    expect(`${unavailable.message}\n${unavailable.stack ?? ""}`).not.toMatch(
      new RegExp(`${stdoutCanary}|${stderrCanary}`, "u"),
    );
  });

  it("rejects invalid process deadlines with the same fixed failure", () => {
    for (const timeoutMs of [0, 300_001, Number.NaN]) {
      expect(() => new NodeChildProcessRunner({ timeoutMs })).toThrow(
        CredentialUnavailableError,
      );
    }
  });
});

describe("OsCredentialSecretStore", () => {
  for (const contractCase of secretStoreConformance(
    () => new OsCredentialSecretStore(new MemoryCredentialPort()),
  )) {
    it(contractCase.name, contractCase.run);
  }

  it("also runs the reusable package suite as one integration gate", async () => {
    await runConformanceSuite(
      secretStoreConformance(
        () => new OsCredentialSecretStore(new MemoryCredentialPort()),
      ),
    );
  });

  it("round-trips empty and arbitrary binary values through safe ASCII envelopes", async () => {
    const credentials = new MemoryCredentialPort();
    const store = new OsCredentialSecretStore(credentials);
    for (const value of [
      new Uint8Array(),
      Uint8Array.from([0, 10, 13, 255, 1, 2, 3]),
    ]) {
      await store.put(space("space-binary"), ref(), value);
      await expect(store.get(space("space-binary"), ref())).resolves.toEqual(
        value,
      );
      const persisted = [...credentials.values.values()][0];
      expect(persisted).toBeDefined();
      expect(persisted?.byteLength).toBeGreaterThanOrEqual(8);
      expect(persisted?.includes(0)).toBe(false);
      expect(persisted?.includes(10)).toBe(false);
      expect(persisted?.includes(13)).toBe(false);
    }
  });

  it("round-trips arbitrary binary values through the Keychain transport", async () => {
    const runner = new KeychainMemoryRunner();
    const store = new OsCredentialSecretStore(
      new MacOsKeychainCredentialStore(runner),
    );
    const scoped = space("space-keychain");
    const secretRef = ref();
    const value = Uint8Array.from([0, 10, 13, 255, 1, 2, 3]);
    await store.put(scoped, secretRef, value);
    await expect(store.get(scoped, secretRef)).resolves.toEqual(value);
    expect(
      runner.requests.flatMap((request) => request.args).join(" "),
    ).not.toMatch(/space-keychain|connector-a|provider-a|access-token/u);
    await store.delete(scoped, secretRef);
    await expect(store.get(scoped, secretRef)).rejects.toBeInstanceOf(
      CredentialUnavailableError,
    );
  });

  it("derives stable opaque keys from space and every SecretRef component", async () => {
    const credentials = new MemoryCredentialPort();
    const store = new OsCredentialSecretStore(credentials);
    const base = ref();
    const variants: readonly [ReturnType<typeof space>, SecretRef][] = [
      [space("space-a"), base],
      [space("space-b"), base],
      [space("space-a"), { ...base, connectorInstanceId: "connector-b" }],
      [space("space-a"), { ...base, provider: "provider-b" }],
      [space("space-a"), { ...base, credentialVersion: 8 }],
      [space("space-a"), { ...base, name: "refresh-token" }],
    ];
    for (const [scope, secretRef] of variants)
      await store.put(
        scope,
        secretRef,
        new TextEncoder().encode("canary-value"),
      );

    expect(new Set(credentials.keys).size).toBe(variants.length);
    for (const key of credentials.keys) {
      expect(key).toMatch(/^secret\.v1\.[a-f0-9]{64}$/u);
      expect(key).not.toMatch(
        /space-a|space-b|connector|provider|access-token|refresh-token|canary/u,
      );
    }
    expect(deriveSecretCredentialKey(space("space-a"), base)).toBe(
      deriveSecretCredentialKey(space("space-a"), base),
    );
  });

  it("fails closed on malformed or non-canonical stored envelopes", async () => {
    const credentials = new MemoryCredentialPort();
    const scoped = space("space-malformed");
    const secretRef = ref();
    const key = deriveSecretCredentialKey(scoped, secretRef);
    credentials.values.set(key, new TextEncoder().encode("mcss1:1:AB"));
    await expect(
      new OsCredentialSecretStore(credentials).get(scoped, secretRef),
    ).rejects.toBeInstanceOf(CredentialUnavailableError);
  });
});

function space(spaceId: string) {
  return createSpaceContext({
    spaceId,
    principalId: `principal-${spaceId}`,
    authority: "connector",
    capabilities: ["source:read", "source:manage"],
  });
}

function ref(): SecretRef {
  return {
    connectorInstanceId: "connector-a",
    provider: "provider-a",
    credentialVersion: 7,
    name: "access-token",
  };
}

function result(
  exitCode: number,
  stdout: Uint8Array<ArrayBufferLike> = new Uint8Array(),
): ChildProcessResult {
  return { exitCode, stdout, stderr: new Uint8Array() };
}

function withNewline(value: Uint8Array<ArrayBufferLike>): Uint8Array {
  const output = new Uint8Array(value.byteLength + 1);
  output.set(value);
  output[output.length - 1] = 10;
  return output;
}

async function captureError(operation: () => Promise<unknown>): Promise<Error> {
  try {
    await operation();
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error("Operation rejected with a non-Error value");
  }
  throw new Error("Operation unexpectedly succeeded");
}
