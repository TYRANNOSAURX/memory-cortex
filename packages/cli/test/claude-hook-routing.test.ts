import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, parse, sep } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  claudeHookRoutingPolicyPath,
  isRoutingRequired,
  readClaudeHookRoutingPolicy,
  resolveClaudeHookRealm,
  resolveClaudeHookRealmFromState,
  routingRequiredMarkerPath,
  writeClaudeHookRoutingPolicy,
  type ClaudeHookRoutingPolicy,
  type ValidatedClaudeHookRoutingPolicy,
} from "../src/claude-hook-routing.js";

const KNOWN_INSTALL_IDS = new Set(["personal", "work"]);
const fixtureRoots = new Set<string>();

afterEach(async () => {
  await Promise.all(
    [...fixtureRoots].map((root) => rm(root, { force: true, recursive: true })),
  );
  fixtureRoots.clear();
});

describe("Claude hook realm routing", () => {
  it("routes both realms without broadcasting", async () => {
    const fixture = await routingFixture();
    const policy = await persistedPolicy(fixture.state, [
      { root: fixture.personal, installId: "personal" },
      { root: fixture.work, installId: "work" },
    ]);

    await expect(
      resolveClaudeHookRealm(policy, fixture.personal),
    ).resolves.toEqual({ status: "route", installId: "personal" });
    await expect(resolveClaudeHookRealm(policy, fixture.work)).resolves.toEqual(
      {
        status: "route",
        installId: "work",
      },
    );
  });

  it("canonicalizes a symlinked rule root and routes through the symlink", async () => {
    const fixture = await routingFixture();
    const alias = join(fixture.root, "work-alias");
    await symlink(fixture.work, alias, "dir");

    const policy = await persistedPolicy(fixture.state, [
      { root: alias, installId: "work" },
    ]);

    expect(policy.policy.rules[0]?.root).toBe(await realpath(fixture.work));
    await expect(resolveClaudeHookRealm(policy, alias)).resolves.toEqual({
      status: "route",
      installId: "work",
    });
  });

  it("denies the bare parent when only child roots are configured", async () => {
    const fixture = await routingFixture();
    const policy = await persistedPolicy(fixture.state, [
      { root: fixture.personal, installId: "personal" },
      { root: fixture.work, installId: "work" },
    ]);

    await expect(
      resolveClaudeHookRealm(policy, fixture.workspace),
    ).resolves.toEqual({ status: "deny", reason: "no-match" });
  });

  it("uses component boundaries rather than textual prefixes", async () => {
    const fixture = await routingFixture();
    const workTools = join(fixture.workspace, "work-tools");
    await mkdir(workTools);
    const policy = await persistedPolicy(fixture.state, [
      { root: fixture.work, installId: "work" },
    ]);

    await expect(resolveClaudeHookRealm(policy, workTools)).resolves.toEqual({
      status: "deny",
      reason: "no-match",
    });

    const reversePolicy = await persistedPolicy(
      fixture.state,
      [{ root: workTools, installId: "personal" }],
      2,
    );
    await expect(
      resolveClaudeHookRealm(reversePolicy, fixture.work),
    ).resolves.toEqual({ status: "deny", reason: "no-match" });
  });

  it("selects the longest nested matching root", async () => {
    const fixture = await routingFixture();
    const nested = join(fixture.personal, "nested");
    await mkdir(nested);
    const policy = await persistedPolicy(fixture.state, [
      { root: fixture.personal, installId: "personal" },
      { root: nested, installId: "work" },
    ]);

    await expect(resolveClaudeHookRealm(policy, nested)).resolves.toEqual({
      status: "route",
      installId: "work",
    });
  });

  it("rejects duplicate canonical roots, including symlink aliases", async () => {
    const fixture = await routingFixture();
    const alias = join(fixture.root, "personal-alias");
    await symlink(fixture.personal, alias, "dir");

    await expect(
      writeClaudeHookRoutingPolicy(
        fixture.state,
        policyFor([
          { root: fixture.personal, installId: "personal" },
          { root: alias, installId: "work" },
        ]),
        KNOWN_INSTALL_IDS,
      ),
    ).rejects.toMatchObject({ code: "command-invalid" });
  });

  it("rejects equal-specificity conflicts as duplicate canonical roots", async () => {
    const fixture = await routingFixture();

    await expect(
      writeClaudeHookRoutingPolicy(
        fixture.state,
        policyFor([
          { root: fixture.personal, installId: "personal" },
          { root: fixture.personal, installId: "work" },
        ]),
        KNOWN_INSTALL_IDS,
      ),
    ).rejects.toMatchObject({ code: "command-invalid" });
  });

  it.each([
    ["missing", undefined],
    ["relative", "workspace/personal"],
    ["NUL-containing", "/workspace/personal\0escape"],
    ["oversized", `/${"a".repeat(4_096)}`],
  ])("denies a %s cwd without resolving it", async (_name, cwd) => {
    const fixture = await routingFixture();
    const policy = await persistedPolicy(fixture.state, [
      { root: fixture.personal, installId: "personal" },
    ]);

    await expect(
      resolveClaudeHookRealm(policy, cwd as unknown as string),
    ).resolves.toEqual({ status: "deny", reason: "cwd-invalid" });
  });

  it("denies a nonexistent cwd", async () => {
    const fixture = await routingFixture();
    const policy = await persistedPolicy(fixture.state, [
      { root: fixture.personal, installId: "personal" },
    ]);

    await expect(
      resolveClaudeHookRealm(policy, join(fixture.root, "missing")),
    ).resolves.toEqual({ status: "deny", reason: "cwd-unresolvable" });
  });

  it("denies other cwd realpath failures", async () => {
    const fixture = await routingFixture();
    const first = join(fixture.root, "loop-a");
    const second = join(fixture.root, "loop-b");
    await symlink(second, first);
    await symlink(first, second);

    const policy = await persistedPolicy(fixture.state, []);
    await expect(resolveClaudeHookRealm(policy, first)).resolves.toEqual({
      status: "deny",
      reason: "cwd-unresolvable",
    });
  });

  it("rejects a relative rule root in the hardened pure resolver", async () => {
    const fixture = await routingFixture();
    await expect(
      resolveClaudeHookRealm(
        validatedFor([{ root: "workspace/work", installId: "work" }]),
        fixture.work,
      ),
    ).resolves.toEqual({ status: "deny", reason: "policy-invalid" });
  });

  it("rejects an unvalidated policy object in the pure resolver", async () => {
    const fixture = await routingFixture();
    await expect(
      resolveClaudeHookRealm(
        { rules: [] } as unknown as ValidatedClaudeHookRoutingPolicy,
        fixture.personal,
      ),
    ).resolves.toEqual({ status: "deny", reason: "policy-invalid" });
  });

  it("returns null only when the policy is absent", async () => {
    const fixture = await routingFixture();

    await expect(
      readClaudeHookRoutingPolicy(fixture.state),
    ).resolves.toBeNull();
  });

  it("throws for a present corrupt policy", async () => {
    const fixture = await routingFixture();
    await writeRawPolicy(fixture.state, "{");

    await expect(
      readClaudeHookRoutingPolicy(fixture.state),
    ).rejects.toMatchObject({ code: "state-invalid" });
  });

  it("rejects exact-key comma forgery on read", async () => {
    const fixture = await routingFixture();
    await writeRawPolicy(
      fixture.state,
      `${JSON.stringify({
        format: "memory-cortex/claude-hook-routing",
        version: 1,
        "revision,rules": 1,
      })}\n`,
    );

    await expect(
      readClaudeHookRoutingPolicy(fixture.state),
    ).rejects.toMatchObject({ code: "state-invalid" });
  });

  it.each([
    ["negative", "-1"],
    ["float", "1.5"],
    ["NaN", "NaN"],
    ["unsafe integer", String(Number.MAX_SAFE_INTEGER + 1)],
    ["string", '"2"'],
  ])("rejects a %s revision on read", async (_name, revision) => {
    const fixture = await routingFixture();
    await writeRawPolicy(
      fixture.state,
      `{"format":"memory-cortex/claude-hook-routing","version":1,"revision":${revision},"rules":[]}\n`,
    );

    await expect(
      readClaudeHookRoutingPolicy(fixture.state),
    ).rejects.toMatchObject({ code: "state-invalid" });
  });

  it("rejects extra policy and rule keys on write and read", async () => {
    const fixture = await routingFixture();
    await expect(
      writeClaudeHookRoutingPolicy(
        fixture.state,
        {
          ...policyFor([{ root: fixture.personal, installId: "personal" }]),
          extra: true,
        } as ClaudeHookRoutingPolicy,
        KNOWN_INSTALL_IDS,
      ),
    ).rejects.toMatchObject({ code: "command-invalid" });

    await writeRawPolicy(
      fixture.state,
      `${JSON.stringify({
        ...policyFor([
          { root: fixture.personal, installId: "personal", extra: true },
        ] as unknown as ClaudeHookRoutingPolicy["rules"]),
      })}\n`,
    );
    await expect(
      readClaudeHookRoutingPolicy(fixture.state),
    ).rejects.toMatchObject({ code: "state-invalid" });
  });

  it("rejects a policy-level extra key on read", async () => {
    const fixture = await routingFixture();
    await writeRawPolicy(
      fixture.state,
      `${JSON.stringify({ ...policyFor([]), extra: true })}\n`,
    );

    await expect(
      readClaudeHookRoutingPolicy(fixture.state),
    ).rejects.toMatchObject({ code: "state-invalid" });
  });

  it("treats unsafe persisted roots as an invalid policy", async () => {
    const fixture = await routingFixture();
    await writeRawPolicy(
      fixture.state,
      `${JSON.stringify(
        policyFor([{ root: parse(homedir()).root, installId: "personal" }]),
      )}\n`,
    );

    await expect(
      readClaudeHookRoutingPolicy(fixture.state),
    ).rejects.toMatchObject({ code: "state-invalid" });
  });

  it("rejects unsupported metadata and malformed or missing roots on write", async () => {
    const fixture = await routingFixture();
    const invalidPolicies: readonly unknown[] = [
      {
        ...policyFor([{ root: fixture.personal, installId: "personal" }]),
        version: 2,
      },
      {
        ...policyFor([{ root: fixture.personal, installId: "personal" }]),
        revision: 0,
      },
      policyFor([{ root: "workspace/personal", installId: "personal" }]),
      policyFor([
        { root: join(fixture.root, "missing"), installId: "personal" },
      ]),
    ];

    for (const policy of invalidPolicies) {
      await expect(
        writeClaudeHookRoutingPolicy(
          fixture.state,
          policy as ClaudeHookRoutingPolicy,
          KNOWN_INSTALL_IDS,
        ),
      ).rejects.toMatchObject({ code: "command-invalid" });
    }
  });

  it.each(["personal", "zzz-nonexistent-install"])(
    "rejects unknown install id %s at write time",
    async (installId) => {
      const fixture = await routingFixture();
      await expect(
        writeClaudeHookRoutingPolicy(
          fixture.state,
          policyFor([{ root: fixture.personal, installId }]),
          new Set(["work"]),
        ),
      ).rejects.toMatchObject({ code: "command-invalid" });
    },
  );

  it("fails closed when installed ids cannot establish a rule's install id", async () => {
    const fixture = await routingFixture();
    await expect(
      writeClaudeHookRoutingPolicy(
        fixture.state,
        policyFor([{ root: fixture.personal, installId: "personal" }]),
      ),
    ).rejects.toMatchObject({ code: "command-invalid" });
  });

  it("rejects filesystem root, shallow roots, and roots outside home on write", async () => {
    const fixture = await routingFixture();
    const canonicalHome = await realpath(homedir());
    const filesystemRoot = parse(canonicalHome).root;
    const firstHomeComponent = canonicalHome
      .slice(filesystemRoot.length)
      .split(sep)
      .find((component) => component.length > 0);
    if (firstHomeComponent === undefined)
      throw new Error("home directory has no path components");
    const shallowRoot = join(filesystemRoot, firstHomeComponent);
    const outsideHome = await realpath(tmpdir());

    for (const root of [filesystemRoot, shallowRoot, outsideHome]) {
      await expect(
        writeClaudeHookRoutingPolicy(
          fixture.state,
          policyFor([{ root, installId: "personal" }]),
          KNOWN_INSTALL_IDS,
        ),
      ).rejects.toMatchObject({ code: "command-invalid" });
    }
  });

  it("rejects a present policy larger than 64KB", async () => {
    const fixture = await routingFixture();
    await mkdir(fixture.state, { mode: 0o700 });
    await writeFile(
      claudeHookRoutingPolicyPath(fixture.state),
      " ".repeat(64 * 1_024 + 1),
      { mode: 0o600 },
    );

    await expect(
      readClaudeHookRoutingPolicy(fixture.state),
    ).rejects.toMatchObject({ code: "state-invalid" });
  });

  it("enforces the 64-rule hard cap", async () => {
    const fixture = await routingFixture();
    const roots = await Promise.all(
      Array.from({ length: 65 }, async (_, index) => {
        const root = join(fixture.root, `root-${String(index)}`);
        await mkdir(root);
        return { root, installId: "personal" };
      }),
    );

    await expect(
      writeClaudeHookRoutingPolicy(
        fixture.state,
        policyFor(roots),
        KNOWN_INSTALL_IDS,
      ),
    ).rejects.toMatchObject({ code: "command-invalid" });
  });

  it("enforces the 64-rule hard cap on read", async () => {
    const fixture = await routingFixture();
    await writeRawPolicy(
      fixture.state,
      `${JSON.stringify(
        policyFor(
          Array.from({ length: 65 }, () => ({
            root: fixture.personal,
            installId: "personal",
          })),
        ),
      )}\n`,
    );

    await expect(
      readClaudeHookRoutingPolicy(fixture.state),
    ).rejects.toMatchObject({ code: "state-invalid" });
  });

  it("writes atomically as private JSON and round-trips it", async () => {
    const fixture = await routingFixture();
    const input = policyFor([
      { root: fixture.personal, installId: "personal" },
    ]);

    await writeClaudeHookRoutingPolicy(fixture.state, input, KNOWN_INSTALL_IDS);

    const path = claudeHookRoutingPolicyPath(fixture.state);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await readFile(path, "utf8")).endsWith("\n")).toBe(true);
    await expect(readClaudeHookRoutingPolicy(fixture.state)).resolves.toEqual({
      policy: policyFor([
        { root: await realpath(fixture.personal), installId: "personal" },
      ]),
      unresolvableRoots: [],
    });
  });

  it("requires every write revision to be strictly greater", async () => {
    const fixture = await routingFixture();
    const rules = [{ root: fixture.personal, installId: "personal" }] as const;
    await writeClaudeHookRoutingPolicy(
      fixture.state,
      policyFor(rules, 2),
      KNOWN_INSTALL_IDS,
    );

    for (const revision of [2, 1]) {
      await expect(
        writeClaudeHookRoutingPolicy(
          fixture.state,
          policyFor(rules, revision),
          KNOWN_INSTALL_IDS,
        ),
      ).rejects.toMatchObject({ code: "command-invalid" });
    }
  });

  it("keeps live realms routable while a deleted winning root denies", async () => {
    const fixture = await routingFixture();
    await persistedPolicy(fixture.state, [
      { root: fixture.personal, installId: "personal" },
      { root: fixture.work, installId: "work" },
    ]);
    await rm(fixture.work, { recursive: true });

    await expect(
      resolveClaudeHookRealmFromState(fixture.state, fixture.personal),
    ).resolves.toEqual({ status: "route", installId: "personal" });
    await expect(
      resolveClaudeHookRealmFromState(fixture.state, fixture.work),
    ).resolves.toEqual({ status: "deny", reason: "root-unavailable" });
  });

  it("denies a fully resolvable cwd under a root marked unavailable at read time", async () => {
    const fixture = await routingFixture();
    await persistedPolicy(fixture.state, [
      { root: fixture.personal, installId: "personal" },
      { root: fixture.work, installId: "work" },
    ]);

    await rm(fixture.work, { recursive: true });
    const validated = await readClaudeHookRoutingPolicy(fixture.state);
    if (validated === null) throw new Error("routing policy was not persisted");
    expect(validated.unresolvableRoots).toEqual([fixture.work]);

    // The root comes back (Dropbox remounts): the cwd now realpaths cleanly,
    // so this exercises the routing branch, not the realpath-failure branch.
    const nested = join(fixture.work, "project");
    await mkdir(nested, { recursive: true });

    await expect(resolveClaudeHookRealm(validated, nested)).resolves.toEqual({
      status: "deny",
      reason: "root-unavailable",
    });
    await expect(
      resolveClaudeHookRealm(validated, fixture.personal),
    ).resolves.toEqual({ status: "route", installId: "personal" });

    // A structurally equal copy must deny identically: unavailability lives in
    // the data, not in a side table keyed on object identity.
    const copy = JSON.parse(
      JSON.stringify(validated),
    ) as ValidatedClaudeHookRoutingPolicy;
    expect(copy).not.toBe(validated);
    await expect(resolveClaudeHookRealm(copy, nested)).resolves.toEqual({
      status: "deny",
      reason: "root-unavailable",
    });
  });

  it("rejects the home directory itself as a rule root", async () => {
    const fixture = await routingFixture();
    const canonicalHome = await realpath(homedir());

    await expect(
      writeClaudeHookRoutingPolicy(
        fixture.state,
        policyFor([{ root: canonicalHome, installId: "personal" }]),
        KNOWN_INSTALL_IDS,
      ),
    ).rejects.toMatchObject({ code: "command-invalid" });

    await expect(
      resolveClaudeHookRealm(
        validatedFor([{ root: canonicalHome, installId: "personal" }]),
        fixture.personal,
      ),
    ).resolves.toEqual({ status: "deny", reason: "policy-invalid" });
  });

  it("repairs a corrupt policy through the write path", async () => {
    const fixture = await routingFixture();
    await writeRawPolicy(fixture.state, "{ not json");

    await expect(
      readClaudeHookRoutingPolicy(fixture.state),
    ).rejects.toMatchObject({ code: "state-invalid" });

    await writeClaudeHookRoutingPolicy(
      fixture.state,
      policyFor([{ root: fixture.personal, installId: "personal" }]),
      KNOWN_INSTALL_IDS,
    );

    const repaired = await readClaudeHookRoutingPolicy(fixture.state);
    expect(repaired?.policy.rules).toEqual([
      { root: await realpath(fixture.personal), installId: "personal" },
    ]);
  });

  it("repairs a policy whose persisted root became illegal", async () => {
    const fixture = await routingFixture();
    await writeRawPolicy(
      fixture.state,
      `${JSON.stringify(
        policyFor([{ root: await realpath(homedir()), installId: "personal" }]),
        null,
        2,
      )}\n`,
    );

    await expect(
      readClaudeHookRoutingPolicy(fixture.state),
    ).rejects.toMatchObject({ code: "state-invalid" });

    await writeClaudeHookRoutingPolicy(
      fixture.state,
      policyFor([{ root: fixture.work, installId: "work" }]),
      KNOWN_INSTALL_IDS,
    );

    const repaired = await readClaudeHookRoutingPolicy(fixture.state);
    expect(repaired?.policy.rules).toEqual([
      { root: await realpath(fixture.work), installId: "work" },
    ]);
  });

  it("refuses to overwrite a policy file with unsafe ownership metadata", async () => {
    const fixture = await routingFixture();
    await writeRawPolicy(fixture.state, `${JSON.stringify(policyFor([]))}\n`);
    await chmod(claudeHookRoutingPolicyPath(fixture.state), 0o644);

    await expect(
      writeClaudeHookRoutingPolicy(
        fixture.state,
        policyFor([{ root: fixture.personal, installId: "personal" }], 9),
        KNOWN_INSTALL_IDS,
      ),
    ).rejects.toMatchObject({ code: "state-permissions" });

    expect(
      (await stat(claudeHookRoutingPolicyPath(fixture.state))).mode & 0o777,
    ).toBe(0o644);
    expect(
      JSON.parse(
        await readFile(claudeHookRoutingPolicyPath(fixture.state), "utf8"),
      ),
    ).toEqual(policyFor([]));
  });

  it("serializes concurrent writes through equivalent state directory paths", async () => {
    const fixture = await routingFixture();
    await writeClaudeHookRoutingPolicy(
      fixture.state,
      policyFor([{ root: fixture.personal, installId: "personal" }], 1),
      KNOWN_INSTALL_IDS,
    );

    // Same directory, different spelling: the parent is reached via a symlink.
    const parentAlias = join(fixture.root, "state-parent-alias");
    await symlink(fixture.root, parentAlias, "dir");
    const aliasedState = join(parentAlias, "state");
    expect(aliasedState).not.toBe(fixture.state);
    expect(await realpath(aliasedState)).toBe(await realpath(fixture.state));

    const contenders = [fixture.state, aliasedState].map((stateDirectory) =>
      writeClaudeHookRoutingPolicy(
        stateDirectory,
        policyFor([{ root: fixture.work, installId: "work" }], 2),
        KNOWN_INSTALL_IDS,
      ),
    );
    const outcomes = await Promise.allSettled(contenders);

    // Serialized: the loser observes revision 2 as the floor and is refused.
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(rejected).toHaveLength(1);
    const failure = (rejected[0] as PromiseRejectedResult).reason as {
      readonly code?: unknown;
    };
    // Either serialization signal is proof: the loser was blocked by the lock,
    // or it ran second and lost the compare-and-swap against revision 2.
    expect(["command-invalid", "state-busy"]).toContain(failure.code);

    const persisted = await readClaudeHookRoutingPolicy(fixture.state);
    expect(persisted?.policy.revision).toBe(2);
  });

  it("reports the routing-required marker as absent or present", async () => {
    const fixture = await routingFixture();
    await expect(isRoutingRequired(fixture.state)).resolves.toBe(false);
    await writeFile(routingRequiredMarkerPath(fixture.state), "required\n", {
      mode: 0o600,
    });
    await expect(isRoutingRequired(fixture.state)).resolves.toBe(true);
  });
});

function validatedFor(
  rules: ClaudeHookRoutingPolicy["rules"],
  revision = 1,
): ValidatedClaudeHookRoutingPolicy {
  return { policy: policyFor(rules, revision), unresolvableRoots: [] };
}

function policyFor(
  rules: ClaudeHookRoutingPolicy["rules"],
  revision = 1,
): ClaudeHookRoutingPolicy {
  return {
    format: "memory-cortex/claude-hook-routing",
    version: 1,
    revision,
    rules,
  };
}

async function persistedPolicy(
  stateDirectory: string,
  rules: ClaudeHookRoutingPolicy["rules"],
  revision = 1,
): Promise<ValidatedClaudeHookRoutingPolicy> {
  await writeClaudeHookRoutingPolicy(
    stateDirectory,
    policyFor(rules, revision),
    KNOWN_INSTALL_IDS,
  );
  const policy = await readClaudeHookRoutingPolicy(stateDirectory);
  if (policy === null) throw new Error("routing policy was not persisted");
  return policy;
}

async function writeRawPolicy(
  stateDirectory: string,
  contents: string,
): Promise<void> {
  await mkdir(stateDirectory, { mode: 0o700, recursive: true });
  await writeFile(claudeHookRoutingPolicyPath(stateDirectory), contents, {
    mode: 0o600,
  });
}

async function routingFixture(): Promise<{
  readonly root: string;
  readonly state: string;
  readonly workspace: string;
  readonly personal: string;
  readonly work: string;
}> {
  const root = await mkdtemp(
    join(await realpath(process.cwd()), ".memory-cortex-routing-"),
  );
  fixtureRoots.add(root);
  const state = join(root, "state");
  const workspace = join(root, "workspace");
  const personal = join(workspace, "personal-projects");
  const work = join(workspace, "work");
  await mkdir(personal, { recursive: true });
  await mkdir(work);
  return { root, state, workspace, personal, work };
}
