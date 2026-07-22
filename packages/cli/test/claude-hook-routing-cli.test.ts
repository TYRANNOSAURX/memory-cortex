import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, relative } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { executeClaudeHookRoutingCommand } from "../src/claude-hook-routing-cli.js";
import {
  claudeHookRoutingPolicyPath,
  requireClaudeHookRouting,
} from "../src/claude-hook-routing.js";

const KNOWN_INSTALL_IDS = new Set(["personal", "work"]);
const fixtureRoots = new Set<string>();

afterEach(async () => {
  await Promise.all(
    [...fixtureRoots].map((root) => rm(root, { force: true, recursive: true })),
  );
  fixtureRoots.clear();
});

describe("routing command family", () => {
  it("reports an absent policy without creating one", async () => {
    const fixture = await routingFixture();

    const result = await run(fixture, ["routing", "show"]);

    expect(result.exitCode).toBe(0);
    expect(payload(result)).toEqual({
      ok: true,
      command: "routing-show",
      routingRequired: false,
      policyStatus: "absent",
      policy: null,
      unresolvableRoots: [],
    });
    await expect(
      stat(claudeHookRoutingPolicyPath(await realpath(fixture.state))),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("installs a policy and surfaces it through show and verify", async () => {
    const fixture = await routingFixture();

    const set = await run(fixture, [
      "routing",
      "set",
      "--rule",
      `${fixture.personal}=personal`,
      "--rule",
      `${fixture.work}=work`,
    ]);

    expect(set.exitCode).toBe(0);
    expect(payload(set)).toEqual({
      ok: true,
      command: "routing-set",
      revision: 1,
      rules: [
        { root: await realpath(fixture.personal), installId: "personal" },
        { root: await realpath(fixture.work), installId: "work" },
      ],
    });

    const shown = payload(await run(fixture, ["routing", "show"])) as {
      readonly policy: { readonly revision: number; readonly rules: unknown[] };
      readonly policyStatus: string;
    };
    expect(shown.policyStatus).toBe("present");
    expect(shown.policy.revision).toBe(1);
    expect(shown.policy.rules).toHaveLength(2);

    const verified = await run(fixture, ["routing", "verify"]);
    expect(verified.exitCode).toBe(0);
    expect(payload(verified)).toMatchObject({
      ok: true,
      status: "valid",
      revision: 1,
      ruleCount: 2,
      unresolvableRoots: [],
    });
  });

  it("replaces the whole policy and bumps the revision", async () => {
    const fixture = await routingFixture();
    await run(fixture, [
      "routing",
      "set",
      "--rule",
      `${fixture.personal}=personal`,
      "--rule",
      `${fixture.work}=work`,
    ]);

    const replaced = await run(fixture, [
      "routing",
      "set",
      "--rule",
      `${fixture.work}=work`,
    ]);

    expect(replaced.exitCode).toBe(0);
    expect(payload(replaced)).toEqual({
      ok: true,
      command: "routing-set",
      revision: 2,
      rules: [{ root: await realpath(fixture.work), installId: "work" }],
    });
    await expect(
      run(fixture, ["routing", "test", "--cwd", fixture.personal]),
    ).resolves.toMatchObject({ exitCode: 0 });
    expect(
      payload(
        await run(fixture, ["routing", "test", "--cwd", fixture.personal]),
      ),
    ).toMatchObject({ status: "deny", reason: "no-match" });
  });

  it("canonicalizes a symlinked root at write time", async () => {
    const fixture = await routingFixture();
    const alias = join(fixture.root, "work-alias");
    await symlink(fixture.work, alias, "dir");

    const set = await run(fixture, [
      "routing",
      "set",
      "--rule",
      `${alias}=work`,
    ]);

    expect(payload(set)).toMatchObject({
      rules: [{ root: await realpath(fixture.work), installId: "work" }],
    });
    expect(
      payload(await run(fixture, ["routing", "test", "--cwd", alias])),
    ).toMatchObject({ status: "route", installId: "work" });
  });

  describe("lockout guard", () => {
    it("refuses a rule-less policy that would deny every realm", async () => {
      const fixture = await routingFixture();
      await run(fixture, [
        "routing",
        "set",
        "--rule",
        `${fixture.personal}=personal`,
      ]);

      const emptied = await run(fixture, ["routing", "set"]);

      expect(emptied.exitCode).toBe(1);
      expect(payload(emptied)).toEqual({ ok: false, code: "command-invalid" });
      // The previously installed policy is untouched.
      expect(payload(await run(fixture, ["routing", "show"]))).toMatchObject({
        policyStatus: "present",
        policy: { revision: 1 },
      });
    });

    it("refuses an unknown install id without writing", async () => {
      const fixture = await routingFixture();

      const result = await run(fixture, [
        "routing",
        "set",
        "--rule",
        `${fixture.personal}=stranger`,
      ]);

      expect(result.exitCode).toBe(1);
      expect(payload(result)).toEqual({ ok: false, code: "command-invalid" });
      expect(payload(await run(fixture, ["routing", "show"]))).toMatchObject({
        policyStatus: "absent",
      });
    });

    it("refuses a root that does not exist without writing", async () => {
      const fixture = await routingFixture();

      const result = await run(fixture, [
        "routing",
        "set",
        "--rule",
        `${join(fixture.workspace, "absent")}=personal`,
      ]);

      expect(result.exitCode).toBe(1);
      expect(payload(result)).toEqual({ ok: false, code: "command-invalid" });
      expect(payload(await run(fixture, ["routing", "show"]))).toMatchObject({
        policyStatus: "absent",
      });
    });

    it("refuses two rules that canonicalize to the same root", async () => {
      const fixture = await routingFixture();
      const alias = join(fixture.root, "work-alias");
      await symlink(fixture.work, alias, "dir");

      const result = await run(fixture, [
        "routing",
        "set",
        "--rule",
        `${fixture.work}=work`,
        "--rule",
        `${alias}=personal`,
      ]);

      expect(result.exitCode).toBe(1);
      expect(payload(result)).toEqual({ ok: false, code: "command-invalid" });
      expect(payload(await run(fixture, ["routing", "show"]))).toMatchObject({
        policyStatus: "absent",
      });
    });
  });

  describe("verify", () => {
    it("passes when the policy is absent and routing is not required", async () => {
      const fixture = await routingFixture();

      const result = await run(fixture, ["routing", "verify"]);

      expect(result.exitCode).toBe(0);
      expect(payload(result)).toEqual({
        ok: true,
        command: "routing-verify",
        routingRequired: false,
        status: "not-required",
        policyStatus: "absent",
      });
    });

    it("fails when the policy is absent and routing is required", async () => {
      const fixture = await routingFixture();
      await requireClaudeHookRouting(fixture.state);

      const result = await run(fixture, ["routing", "verify"]);

      expect(result.exitCode).toBe(1);
      expect(payload(result)).toEqual({
        ok: false,
        code: "verification-failed",
        command: "routing-verify",
        routingRequired: true,
        reason: "policy-missing",
      });
    });

    it("fails on a corrupt policy while show stays inspectable", async () => {
      const fixture = await routingFixture();
      await run(fixture, [
        "routing",
        "set",
        "--rule",
        `${fixture.personal}=personal`,
      ]);
      await writeFile(
        claudeHookRoutingPolicyPath(await realpath(fixture.state)),
        "{ not json",
        { mode: 0o600 },
      );

      const verified = await run(fixture, ["routing", "verify"]);
      expect(verified.exitCode).toBe(1);
      expect(payload(verified)).toMatchObject({
        code: "verification-failed",
        reason: "policy-invalid",
      });

      const shown = await run(fixture, ["routing", "show"]);
      expect(shown.exitCode).toBe(0);
      expect(payload(shown)).toMatchObject({
        policyStatus: "invalid",
        policy: null,
      });
    });

    it("repairs a corrupt policy through set", async () => {
      const fixture = await routingFixture();
      await run(fixture, [
        "routing",
        "set",
        "--rule",
        `${fixture.personal}=personal`,
      ]);
      await writeFile(
        claudeHookRoutingPolicyPath(await realpath(fixture.state)),
        "{ not json",
        { mode: 0o600 },
      );

      const repaired = await run(fixture, [
        "routing",
        "set",
        "--rule",
        `${fixture.work}=work`,
      ]);

      expect(repaired.exitCode).toBe(0);
      expect(payload(repaired)).toMatchObject({ revision: 1 });
    });
  });

  describe("test", () => {
    it("resolves the full route and deny matrix", async () => {
      const fixture = await routingFixture();
      const workTools = join(fixture.workspace, "work-tools");
      const nested = join(fixture.personal, "memory-cortex", "packages");
      await mkdir(workTools);
      await mkdir(nested, { recursive: true });
      await run(fixture, [
        "routing",
        "set",
        "--rule",
        `${fixture.personal}=personal`,
        "--rule",
        `${fixture.work}=work`,
      ]);

      const cases: readonly [string, Record<string, unknown>][] = [
        [nested, { status: "route", installId: "personal" }],
        [fixture.work, { status: "route", installId: "work" }],
        // Component boundary: a textual prefix must not match.
        [workTools, { status: "deny", reason: "no-match" }],
        // Bare parent of both rule roots.
        [fixture.workspace, { status: "deny", reason: "no-match" }],
        [
          join(fixture.root, "nowhere"),
          { status: "deny", reason: "cwd-unresolvable" },
        ],
        // Relative cwd reaches the resolver and is denied there, not at parse.
        ["workspace/work", { status: "deny", reason: "cwd-invalid" }],
      ];

      for (const [cwd, expected] of cases) {
        const result = await run(fixture, ["routing", "test", "--cwd", cwd]);
        expect(result.exitCode, cwd).toBe(0);
        expect(payload(result), cwd).toMatchObject({
          command: "routing-test",
          cwd,
          ...expected,
        });
      }
    });

    it("denies every cwd when no policy is installed", async () => {
      const fixture = await routingFixture();

      const result = await run(fixture, [
        "routing",
        "test",
        "--cwd",
        fixture.personal,
      ]);

      expect(payload(result)).toMatchObject({
        status: "deny",
        reason: "policy-missing",
        policyStatus: "absent",
      });
    });

    it("mutates nothing in the state directory", async () => {
      const fixture = await routingFixture();
      const workTools = join(fixture.workspace, "work-tools");
      await mkdir(workTools);
      await run(fixture, [
        "routing",
        "set",
        "--rule",
        `${fixture.personal}=personal`,
        "--rule",
        `${fixture.work}=work`,
      ]);
      await requireClaudeHookRouting(fixture.state);

      const before = await snapshot(fixture.state);
      for (const cwd of [
        fixture.personal,
        fixture.work,
        workTools,
        fixture.workspace,
        "relative/path",
        join(fixture.root, "nowhere"),
      ]) {
        await run(fixture, ["routing", "test", "--cwd", cwd]);
      }
      await run(fixture, ["routing", "show"]);
      await run(fixture, ["routing", "verify"]);

      expect(await snapshot(fixture.state)).toEqual(before);
    });
  });

  describe("grammar", () => {
    it.each([
      [["routing"], "no action"],
      [["routing", "bogus"], "unknown action"],
      [["routing", "show", "--cwd", "/tmp"], "show takes no options"],
      [["routing", "verify", "--rule", "/a=b"], "verify takes no options"],
      [["routing", "test"], "test requires --cwd"],
      [["routing", "test", "--cwd", "/a", "--cwd", "/b"], "one cwd only"],
      [["routing", "test", "--cwd", "/a", "--rule", "/a=b"], "stray option"],
      [["routing", "set", "--rule", "relative=personal"], "relative root"],
      [["routing", "set", "--rule", "/a/b"], "missing install id"],
      [["routing", "set", "--rule", "=personal"], "empty root"],
      [["routing", "set", "--rule", "/a/b="], "empty install id"],
      [["routing", "set", "--rule", "/a/b=bad id"], "unsafe install id"],
    ])("rejects %j (%s)", async (argv) => {
      const fixture = await routingFixture();

      const result = await run(fixture, argv);

      expect(result.exitCode).toBe(1);
      expect(payload(result)).toEqual({ ok: false, code: "command-invalid" });
    });

    it("accepts a root containing an equals sign", async () => {
      const fixture = await routingFixture();
      const odd = join(fixture.workspace, "a=b");
      await mkdir(odd);

      const result = await run(fixture, [
        "routing",
        "set",
        "--rule",
        `${odd}=personal`,
      ]);

      expect(payload(result)).toMatchObject({
        rules: [{ root: await realpath(odd), installId: "personal" }],
      });
    });
  });
});

function run(
  fixture: { readonly state: string },
  argv: readonly string[],
): ReturnType<typeof executeClaudeHookRoutingCommand> {
  return executeClaudeHookRoutingCommand(argv, {
    stateDirectory: fixture.state,
    knownInstallIds: KNOWN_INSTALL_IDS,
  });
}

function payload(result: { readonly stdout: string }): unknown {
  return JSON.parse(result.stdout) as unknown;
}

async function snapshot(
  directory: string,
): Promise<readonly (readonly [string, string, number])[]> {
  const root = await realpath(directory);
  const entries: (readonly [string, string, number])[] = [];
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      const metadata = await stat(path);
      entries.push([
        relative(root, path),
        await readFile(path, "utf8"),
        metadata.mode,
      ]);
    }
  };
  await walk(root);
  return entries.sort(([left], [right]) => left.localeCompare(right));
}

/**
 * Roots live under the repository (itself under the canonical home directory)
 * because the policy only accepts strict descendants of home — a temp dir under
 * /tmp would be rejected as unsafe.
 */
async function routingFixture(): Promise<{
  readonly root: string;
  readonly state: string;
  readonly workspace: string;
  readonly personal: string;
  readonly work: string;
}> {
  const root = await mkdtemp(
    join(await realpath(process.cwd()), ".memory-cortex-routing-cli-"),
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
