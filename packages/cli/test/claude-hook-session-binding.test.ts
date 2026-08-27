import { constants } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import { admitClaudeHookInvocation } from "../src/claude-hook-guard.js";
import {
  requireClaudeHookRouting,
  writeClaudeHookRoutingPolicy,
} from "../src/claude-hook-routing.js";
import {
  claimClaudeHookDenialDiagnostic,
  claudeHookSessionStorePath,
  decideClaudeHookSession,
} from "../src/claude-hook-session-binding.js";
import { runLocalHookNode } from "../src/local-hook-node.js";
import type { InstalledLocalRuntimeConfig } from "../src/local-runtime-config.js";
import { claudeHookInstallFixture } from "./claude-hook-install-fixture.js";

const fixtureRoots = new Set<string>();

afterEach(async () => {
  const roots = [...fixtureRoots];
  // Clear first: a cleanup failure must not strand a root in the set and turn
  // one flaky removal into a failure in every subsequent test.
  fixtureRoots.clear();
  await Promise.all(
    roots.map((root) =>
      rm(root, { force: true, maxRetries: 5, recursive: true }).catch(
        () => undefined,
      ),
    ),
  );
});

describe("Claude hook session binding", () => {
  it("establishes a binding on SessionStart and holds later events to it", async () => {
    const fixture = await guardFixture();

    await expect(
      decide(fixture, "SessionStart", route("personal")),
    ).resolves.toEqual({ status: "route", installId: "personal" });
    await expect(
      decide(fixture, "UserPromptSubmit", route("personal")),
    ).resolves.toEqual({ status: "route", installId: "personal" });
    await expect(
      decide(fixture, "PreCompact", route("personal")),
    ).resolves.toEqual({ status: "route", installId: "personal" });
    await expect(
      decide(fixture, "SessionEnd", route("personal")),
    ).resolves.toEqual({ status: "route", installId: "personal" });
  });

  it("quarantines a session whose realm changes mid-flight", async () => {
    const fixture = await guardFixture();
    await decide(fixture, "SessionStart", route("personal"));

    await expect(
      decide(fixture, "UserPromptSubmit", route("work")),
    ).resolves.toEqual({ status: "deny", reason: "session-quarantined" });
  });

  it("keeps a quarantined session denied after the realm returns", async () => {
    const fixture = await guardFixture();
    await decide(fixture, "SessionStart", route("personal"));
    await decide(fixture, "UserPromptSubmit", route("work"));

    // Terminal: the original realm must NOT be able to reclaim the session,
    // otherwise a transcript with a foreign middle resumes in the first ledger.
    await expect(
      decide(fixture, "UserPromptSubmit", route("personal")),
    ).resolves.toEqual({ status: "deny", reason: "session-quarantined" });
    await expect(
      decide(fixture, "SessionEnd", route("personal")),
    ).resolves.toEqual({ status: "deny", reason: "session-quarantined" });
  });

  it("quarantines when a later event cannot resolve a realm at all", async () => {
    const fixture = await guardFixture();
    await decide(fixture, "SessionStart", route("personal"));

    await expect(
      decide(fixture, "UserPromptSubmit", {
        status: "deny",
        reason: "no-match",
      }),
    ).resolves.toEqual({ status: "deny", reason: "session-quarantined" });
    await expect(
      decide(fixture, "SessionEnd", route("personal")),
    ).resolves.toEqual({ status: "deny", reason: "session-quarantined" });
  });

  it("denies resume, compact and end events with no existing binding", async () => {
    const fixture = await guardFixture();

    for (const event of ["UserPromptSubmit", "PreCompact", "SessionEnd"]) {
      await expect(decide(fixture, event, route("personal"))).resolves.toEqual({
        status: "deny",
        reason: "session-unbound",
      });
    }
  });

  it("writes no binding for a denied SessionStart", async () => {
    const fixture = await guardFixture();

    await expect(
      decide(fixture, "SessionStart", { status: "deny", reason: "no-match" }),
    ).resolves.toEqual({ status: "deny", reason: "no-match" });
    await expect(
      decide(fixture, "UserPromptSubmit", route("personal")),
    ).resolves.toEqual({ status: "deny", reason: "session-unbound" });
  });

  it("invalidates a binding when the policy revision changes", async () => {
    const fixture = await guardFixture();
    await decide(fixture, "SessionStart", route("personal"));

    await expect(
      decideClaudeHookSession({
        stateDirectory: fixture.stateDirectory,
        sessionId: fixture.sessionId,
        hookEventName: "UserPromptSubmit",
        policyRevision: 2,
        resolution: route("personal"),
      }),
    ).resolves.toEqual({ status: "deny", reason: "session-quarantined" });
  });

  it("does not double-bind under concurrent hook processes", async () => {
    const fixture = await guardFixture();

    const decisions = await Promise.all([
      decide(fixture, "SessionStart", route("personal")),
      decide(fixture, "SessionStart", route("work")),
      decide(fixture, "SessionStart", route("personal")),
    ]);

    const routed = decisions.filter(({ status }) => status === "route");
    const installIds = new Set(
      routed.map((decision) =>
        decision.status === "route" ? decision.installId : "",
      ),
    );
    // A loser either agrees with the winner or is quarantined for disagreeing.
    // What must never happen is two different realms both being routed.
    expect(installIds.size).toBe(1);
    const bindings = await storeEntries(
      fixture.stateDirectory,
      ".binding.json",
    );
    expect(bindings).toHaveLength(1);
  });

  it("stores no cwd, path, prompt or raw session identifier", async () => {
    const fixture = await guardFixture();
    await decide(fixture, "SessionStart", route("personal"));
    await claimClaudeHookDenialDiagnostic({
      stateDirectory: fixture.stateDirectory,
      sessionId: fixture.sessionId,
    });

    const directory = claudeHookSessionStorePath(fixture.stateDirectory);
    const names = await readdir(directory);
    const contents = await Promise.all(
      names.map((name) => readFile(join(directory, name), "utf8")),
    );
    const blob = [...names, ...contents].join("\n");

    for (const forbidden of [
      fixture.sessionId,
      fixture.personal,
      fixture.work,
      fixture.root,
      "workspace",
      "cwd",
      "transcript",
      "prompt",
    ]) {
      expect(blob).not.toContain(forbidden);
    }
    // The only slash anywhere in the store is the format identifier's own
    // namespace separator — never a filesystem path.
    expect(
      blob.replaceAll("memory-cortex/claude-hook-session-binding", ""),
    ).not.toContain("/");
    const parsed = JSON.parse(
      contents.find((text) => text.trim().length > 0) as string,
    ) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual([
      "createdAt",
      "format",
      "installId",
      "policyRevision",
      "session",
      "status",
      "updatedAt",
      "version",
    ]);
  });

  it("creates the store privately", async () => {
    const fixture = await guardFixture();
    await decide(fixture, "SessionStart", route("personal"));

    const directory = claudeHookSessionStorePath(fixture.stateDirectory);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    for (const name of await readdir(directory)) {
      expect((await stat(join(directory, name))).mode & 0o777).toBe(0o600);
    }
  });

  it("prunes entries past the TTL", async () => {
    const fixture = await guardFixture();
    await decide(fixture, "SessionStart", route("personal"));
    const directory = claudeHookSessionStorePath(fixture.stateDirectory);
    expect(
      await storeEntries(fixture.stateDirectory, ".binding.json"),
    ).toHaveLength(1);

    const stale = new Date(Date.now() - 40 * 24 * 60 * 60 * 1_000);
    for (const name of await readdir(directory)) {
      await utimes(join(directory, name), stale, stale);
    }
    await decideClaudeHookSession({
      stateDirectory: fixture.stateDirectory,
      sessionId: "a-different-session",
      hookEventName: "SessionStart",
      policyRevision: 1,
      resolution: route("personal"),
    });

    const remaining = await storeEntries(
      fixture.stateDirectory,
      ".binding.json",
    );
    expect(remaining).toHaveLength(1);
    // The survivor is the new binding, not the expired one.
    await expect(
      decide(fixture, "UserPromptSubmit", route("personal")),
    ).resolves.toEqual({ status: "deny", reason: "session-unbound" });
  });

  it("denies rather than evicting when the store is at its hard cap", async () => {
    const fixture = await guardFixture();
    const directory = claudeHookSessionStorePath(fixture.stateDirectory);
    await mkdir(directory, { mode: 0o700, recursive: true });
    const now = new Date();
    await Promise.all(
      Array.from({ length: 4_096 }, async (_unused, index) => {
        const digest = index.toString(16).padStart(64, "0");
        const path = join(directory, `${digest}.binding.json`);
        await writeFile(path, "{}\n", { mode: 0o600 });
        // Fresh enough to survive the TTL prune, so the cap is what denies.
        await utimes(path, now, now);
      }),
    );

    // Eviction would be the dangerous behavior here: dropping a live entry to
    // make room can un-quarantine a session. Fail closed instead.
    await expect(
      decide(fixture, "SessionStart", route("personal")),
    ).resolves.toEqual({ status: "deny", reason: "session-store-full" });
  }, 30_000);

  it("rejects malformed session ids and event names", async () => {
    const fixture = await guardFixture();

    for (const sessionId of ["", "with\0nul", 42, null, "x".repeat(1_025)]) {
      await expect(
        decideClaudeHookSession({
          stateDirectory: fixture.stateDirectory,
          sessionId,
          hookEventName: "SessionStart",
          policyRevision: 1,
          resolution: route("personal"),
        }),
      ).resolves.toEqual({ status: "deny", reason: "session-invalid" });
    }
    await expect(
      decide(fixture, "PostToolUse", route("personal")),
    ).resolves.toEqual({ status: "deny", reason: "event-invalid" });
  });

  it("lets exactly one peer process claim the denial diagnostic", async () => {
    const fixture = await guardFixture();

    const claims = await Promise.all([
      claimClaudeHookDenialDiagnostic({
        stateDirectory: fixture.stateDirectory,
        sessionId: fixture.sessionId,
      }),
      claimClaudeHookDenialDiagnostic({
        stateDirectory: fixture.stateDirectory,
        sessionId: fixture.sessionId,
      }),
    ]);

    expect(claims.filter(Boolean)).toHaveLength(1);
  });
});

describe("Claude hook admission guard", () => {
  it("admits the owning realm and silently declines the other", async () => {
    const fixture = await guardFixture();

    await expect(
      admit(fixture, { installId: "personal", cwd: fixture.personal }),
    ).resolves.toMatchObject({ status: "allow" });
    await expect(
      admit(fixture, {
        installId: "work",
        cwd: fixture.personal,
        sessionId: "second",
      }),
    ).resolves.toMatchObject({ status: "other" });
  });

  it("denies when routing is required and the policy is absent", async () => {
    const fixture = await guardFixture({ policy: false });
    await requireClaudeHookRouting(fixture.stateDirectory);

    await expect(
      admit(fixture, { installId: "personal", cwd: fixture.personal }),
    ).resolves.toMatchObject({ status: "deny", reason: "policy-missing" });
  });

  it("denies when routing is required and the policy was deleted", async () => {
    const fixture = await guardFixture();
    await requireClaudeHookRouting(fixture.stateDirectory);
    await rm(join(fixture.stateDirectory, "claude-hook-routing.json"));

    await expect(
      admit(fixture, { installId: "personal", cwd: fixture.personal }),
    ).resolves.toMatchObject({ status: "deny", reason: "policy-missing" });
  });

  it("denies a corrupt policy instead of falling back", async () => {
    const fixture = await guardFixture();
    await writeFile(
      join(fixture.stateDirectory, "claude-hook-routing.json"),
      "{ not json",
      { mode: 0o600 },
    );

    await expect(
      admit(fixture, { installId: "personal", cwd: fixture.personal }),
    ).resolves.toMatchObject({ status: "deny", reason: "guard-failed" });
  });

  it("keeps the routing-required marker sticky and idempotent", async () => {
    const fixture = await guardFixture({ policy: false });

    await requireClaudeHookRouting(fixture.stateDirectory);
    await requireClaudeHookRouting(fixture.stateDirectory);

    const marker = join(fixture.stateDirectory, "routing-required");
    await expect(access(marker, constants.F_OK)).resolves.toBeUndefined();
    expect((await stat(marker)).mode & 0o777).toBe(0o600);
  });

  it("allows the legacy path only against proven sole ownership", async () => {
    const fixture = await guardFixture({ policy: false });
    await fixture.installs.install("personal");

    await expect(
      admit(fixture, { installId: "personal", cwd: fixture.personal }),
    ).resolves.toMatchObject({ status: "allow" });
  });

  it("attributes a sole current-format owner with the stale field timeout", async () => {
    const fixture = await guardFixture({ policy: false });
    await fixture.installs.install("personal", {
      generation: "current-stale",
    });

    await expect(
      admit(fixture, { installId: "personal", cwd: fixture.personal }),
    ).resolves.toMatchObject({ status: "allow" });
  });

  it("denies the legacy path once a second install owns hooks", async () => {
    const fixture = await guardFixture({ policy: false });
    await fixture.installs.install("personal");
    await fixture.installs.install("work");

    // This is the exact broadcast condition the whole control exists to stop.
    for (const installId of ["personal", "work"]) {
      await expect(
        admit(fixture, { installId, cwd: fixture.personal }),
      ).resolves.toMatchObject({
        status: "deny",
        reason: "routing-unproven",
      });
    }
  });

  it("does not prove sole ownership when a peer has canonical zombies", async () => {
    const fixture = await guardFixture({ policy: false });
    await fixture.installs.install("personal");
    await fixture.installs.install("work", { generation: "zombie" });

    await expect(
      admit(fixture, { installId: "personal", cwd: fixture.personal }),
    ).resolves.toMatchObject({
      status: "deny",
      reason: "routing-unproven",
    });
  });

  it("denies the legacy path when no install can be proven at all", async () => {
    const fixture = await guardFixture({ policy: false });

    await expect(
      admit(fixture, { installId: "personal", cwd: fixture.personal }),
    ).resolves.toMatchObject({ status: "deny", reason: "routing-unproven" });
  });

  it("denies when a receipt is unreadable rather than assuming absence", async () => {
    const fixture = await guardFixture({ policy: false });
    await fixture.installs.install("personal");
    await writeFile(
      join(fixture.stateDirectory, "broken.clients.json"),
      "not json",
      { mode: 0o600 },
    );

    await expect(
      admit(fixture, { installId: "personal", cwd: fixture.personal }),
    ).resolves.toMatchObject({ status: "deny", reason: "routing-unproven" });
  });

  it("rejects a candidate identity that disagrees with its config", async () => {
    const fixture = await guardFixture();

    await expect(
      admitClaudeHookInvocation({
        stateDirectory: fixture.stateDirectory,
        claudeSettingsPath: fixture.installs.claudeSettingsPath,
        candidateInstallId: "personal",
        configInstallId: "work",
        payload: {
          session_id: fixture.sessionId,
          hook_event_name: "SessionStart",
          cwd: fixture.personal,
        },
      }),
    ).resolves.toMatchObject({ status: "deny", reason: "identity-mismatch" });
  });

  it("denies missing, relative, NUL-bearing and unrouted cwds", async () => {
    const fixture = await guardFixture();

    for (const cwd of [undefined, "relative/path", "/with\0nul", 7]) {
      await expect(
        admit(fixture, { installId: "personal", cwd }),
      ).resolves.toMatchObject({ status: "deny", reason: "cwd-invalid" });
    }
    await expect(
      admit(fixture, { installId: "personal", cwd: fixture.workspace }),
    ).resolves.toMatchObject({ status: "deny", reason: "no-match" });
  });
});

describe("denied hook invocations touch no realm state", () => {
  it("opens no database and consumes no reconciliation marker", async () => {
    const fixture = await guardFixture();
    const dataRoot = join(fixture.root, "data");
    await mkdir(dataRoot, { mode: 0o700 });
    const marker = join(dataRoot, "restore-reconciliation.json");
    const markerBody = `${JSON.stringify({ sentinel: true })}\n`;
    await writeFile(marker, markerBody, { mode: 0o600 });

    const output = new CollectingWritable();
    const error = new CollectingWritable();
    await runLocalHookNode({
      config: hookConfig(dataRoot),
      spaceKey: "space-1",
      input: Readable.from([
        JSON.stringify({
          session_id: fixture.sessionId,
          transcript_path: join(fixture.root, "transcript.jsonl"),
          // Unrouted: the bare workspace parent has no rule.
          cwd: fixture.workspace,
          hook_event_name: "SessionStart",
          source: "startup",
        }),
      ]),
      output,
      error,
      stateDirectory: fixture.stateDirectory,
      claudeSettingsPath: fixture.installs.claudeSettingsPath,
      installId: "personal",
    });

    // The primary acceptance criterion, asserted directly: the marker the
    // reconciliation step would have consumed is untouched, and the ledger
    // the runtime would have opened was never created.
    await expect(readFile(marker, "utf8")).resolves.toBe(markerBody);
    expect(await readdir(dataRoot)).toEqual(["restore-reconciliation.json"]);
    expect(output.text()).toBe("");
    // A DENY is distinguishable from a CRASH.
    expect(error.text()).toBe("[memory-cortex] hook-not-routed\n");
    expect(error.text()).not.toContain("hook-unavailable");
  });

  it("emits nothing at all when another realm owns the session", async () => {
    const fixture = await guardFixture();
    const dataRoot = join(fixture.root, "data-other");
    await mkdir(dataRoot, { mode: 0o700 });

    const output = new CollectingWritable();
    const error = new CollectingWritable();
    await runLocalHookNode({
      config: hookConfig(dataRoot),
      spaceKey: "space-1",
      input: Readable.from([
        JSON.stringify({
          session_id: fixture.sessionId,
          cwd: fixture.work,
          hook_event_name: "SessionStart",
        }),
      ]),
      output,
      error,
      stateDirectory: fixture.stateDirectory,
      claudeSettingsPath: fixture.installs.claudeSettingsPath,
      installId: "personal",
    });

    expect(await readdir(dataRoot)).toEqual([]);
    expect(output.text()).toBe("");
    expect(error.text()).toBe("");
  });

  it("prints the denial diagnostic only once across peer processes", async () => {
    const fixture = await guardFixture();
    const streams = [new CollectingWritable(), new CollectingWritable()];

    for (const [index, error] of streams.entries()) {
      const dataRoot = join(fixture.root, `peer-${String(index)}`);
      await mkdir(dataRoot, { mode: 0o700 });
      await runLocalHookNode({
        config: hookConfig(dataRoot),
        spaceKey: "space-1",
        input: Readable.from([
          JSON.stringify({
            session_id: fixture.sessionId,
            cwd: fixture.workspace,
            hook_event_name: "SessionStart",
          }),
        ]),
        output: new CollectingWritable(),
        error,
        stateDirectory: fixture.stateDirectory,
        claudeSettingsPath: fixture.installs.claudeSettingsPath,
        installId: index === 0 ? "personal" : "work",
      });
    }

    expect(streams.map((stream) => stream.text()).filter(Boolean)).toEqual([
      "[memory-cortex] hook-not-routed\n",
    ]);
  });
});

describe("session mining disabled at the hook", () => {
  it("still recalls and injects for a session it owns", async () => {
    const fixture = await guardFixture();
    const dataRoot = join(fixture.root, "data-disabled");
    await mkdir(dataRoot, { mode: 0o700 });

    const output = new CollectingWritable();
    const error = new CollectingWritable();
    await runLocalHookNode({
      // cwd routes to THIS install. Mining is off, but recall is a local read
      // and must still run: capture is the only thing the switch suppresses.
      config: {
        ...hookConfig(dataRoot),
        sessions: { enabled: false },
      },
      spaceKey: "space-1",
      input: Readable.from([
        JSON.stringify({
          session_id: fixture.sessionId,
          transcript_path: join(fixture.root, "transcript.jsonl"),
          cwd: fixture.personal,
          hook_event_name: "SessionStart",
          source: "startup",
        }),
      ]),
      output,
      error,
      stateDirectory: fixture.stateDirectory,
      claudeSettingsPath: fixture.installs.claudeSettingsPath,
      installId: "personal",
    });

    // THE FIX: the runtime composed (ledger created) and the retrieval path ran,
    // emitting the memory-cortex context marker — mining being off no longer
    // silences recall.
    expect(await readdir(dataRoot)).not.toEqual([]);
    expect(output.text()).toContain("[memory-cortex]");
    // Still a clean run: neither a routing denial nor a crash.
    expect(error.text()).not.toContain("hook-not-routed");
    expect(error.text()).not.toContain("hook-unavailable");
  });

  it("stays silent and opens no database for a session another realm owns", async () => {
    const fixture = await guardFixture();
    const dataRoot = join(fixture.root, "data-disabled-other");
    await mkdir(dataRoot, { mode: 0o700 });

    const output = new CollectingWritable();
    const error = new CollectingWritable();
    await runLocalHookNode({
      config: {
        ...hookConfig(dataRoot),
        sessions: { enabled: false },
      },
      spaceKey: "space-1",
      input: Readable.from([
        JSON.stringify({
          session_id: fixture.sessionId,
          // Routes to the WORK realm; this install is personal.
          cwd: fixture.work,
          hook_event_name: "SessionStart",
        }),
      ]),
      output,
      error,
      stateDirectory: fixture.stateDirectory,
      claudeSettingsPath: fixture.installs.claudeSettingsPath,
      installId: "personal",
    });

    // No cross-realm recall: nothing composed, nothing injected, nothing said.
    expect(await readdir(dataRoot)).toEqual([]);
    expect(output.text()).toBe("");
    expect(error.text()).toBe("");
  });

  it("denies silently and opens no database at an unrouted cwd", async () => {
    const fixture = await guardFixture();
    const dataRoot = join(fixture.root, "data-disabled-deny");
    await mkdir(dataRoot, { mode: 0o700 });
    const marker = join(dataRoot, "restore-reconciliation.json");
    const markerBody = `${JSON.stringify({ sentinel: true })}\n`;
    await writeFile(marker, markerBody, { mode: 0o600 });

    const output = new CollectingWritable();
    const error = new CollectingWritable();
    await runLocalHookNode({
      config: {
        ...hookConfig(dataRoot),
        sessions: { enabled: false },
      },
      spaceKey: "space-1",
      input: Readable.from([
        JSON.stringify({
          session_id: fixture.sessionId,
          // Bare workspace parent: no rule matches.
          cwd: fixture.workspace,
          hook_event_name: "SessionStart",
        }),
      ]),
      output,
      error,
      stateDirectory: fixture.stateDirectory,
      claudeSettingsPath: fixture.installs.claudeSettingsPath,
      installId: "personal",
    });

    // Fail-closed: no ledger opened, reconciliation marker untouched. And a
    // disabled install stays silent so it never consumes the one diagnostic a
    // routed peer needs.
    expect(await readdir(dataRoot)).toEqual(["restore-reconciliation.json"]);
    await expect(readFile(marker, "utf8")).resolves.toBe(markerBody);
    expect(output.text()).toBe("");
    expect(error.text()).toBe("");
  });

  it("opens the ledger for that same invocation when mining is enabled", async () => {
    // The control. Without it the assertion above would also pass if routing
    // were what rejected the invocation.
    const fixture = await guardFixture();
    const dataRoot = join(fixture.root, "data-enabled");
    await mkdir(dataRoot, { mode: 0o700 });

    const error = new CollectingWritable();
    await runLocalHookNode({
      config: hookConfig(dataRoot),
      spaceKey: "space-1",
      input: Readable.from([
        JSON.stringify({
          session_id: fixture.sessionId,
          transcript_path: join(fixture.root, "transcript.jsonl"),
          cwd: fixture.personal,
          hook_event_name: "SessionStart",
          source: "startup",
        }),
      ]),
      output: new CollectingWritable(),
      error,
      stateDirectory: fixture.stateDirectory,
      claudeSettingsPath: fixture.installs.claudeSettingsPath,
      installId: "personal",
    });

    expect(await readdir(dataRoot)).not.toEqual([]);
    expect(error.text()).not.toContain("hook-not-routed");
  });

  it("admits with capture on when the flag is absent or explicitly true", async () => {
    const fixture = await guardFixture();
    for (const sessionsEnabled of [undefined, true]) {
      await expect(
        admitClaudeHookInvocation({
          stateDirectory: fixture.stateDirectory,
          claudeSettingsPath: fixture.installs.claudeSettingsPath,
          candidateInstallId: "personal",
          configInstallId: "personal",
          sessionsEnabled,
          payload: {
            session_id: `${fixture.sessionId}-${String(sessionsEnabled)}`,
            hook_event_name: "SessionStart",
            cwd: fixture.personal,
          },
        }),
      ).resolves.toEqual({ status: "allow", capture: true });
    }
  });

  it("admits with capture OFF but still routed when mining is disabled", async () => {
    const fixture = await guardFixture();
    // A cwd that routes to THIS install. Disabled must NOT deny — recall still
    // needs to run — it must admit with capture suppressed.
    await expect(
      admitClaudeHookInvocation({
        stateDirectory: fixture.stateDirectory,
        claudeSettingsPath: fixture.installs.claudeSettingsPath,
        candidateInstallId: "personal",
        configInstallId: "personal",
        sessionsEnabled: false,
        payload: {
          session_id: fixture.sessionId,
          hook_event_name: "SessionStart",
          cwd: fixture.personal,
        },
      }),
    ).resolves.toEqual({ status: "allow", capture: false });
  });

  it("denies silently for a disabled install and leaves the diagnostic claim for its peer", async () => {
    const fixture = await guardFixture();
    // An UNROUTED cwd. Disabled it must deny WITHOUT emitting or claiming the
    // one-per-session diagnostic, so the enabled peer can still report it.
    const payload = {
      session_id: fixture.sessionId,
      hook_event_name: "SessionStart",
      cwd: fixture.workspace,
    };
    await expect(
      admitClaudeHookInvocation({
        stateDirectory: fixture.stateDirectory,
        claudeSettingsPath: fixture.installs.claudeSettingsPath,
        candidateInstallId: "personal",
        configInstallId: "personal",
        sessionsEnabled: false,
        payload,
      }),
    ).resolves.toEqual({
      status: "deny",
      reason: "no-match",
      emitDiagnostic: false,
    });

    // The claim is still available to a peer that genuinely denies.
    await expect(
      admitClaudeHookInvocation({
        stateDirectory: fixture.stateDirectory,
        claudeSettingsPath: fixture.installs.claudeSettingsPath,
        candidateInstallId: "work",
        configInstallId: "work",
        payload,
      }),
    ).resolves.toMatchObject({ status: "deny", emitDiagnostic: true });
  });
});

interface GuardFixture {
  readonly root: string;
  readonly stateDirectory: string;
  readonly workspace: string;
  readonly personal: string;
  readonly work: string;
  readonly sessionId: string;
  readonly installs: Awaited<ReturnType<typeof claudeHookInstallFixture>>;
}

async function guardFixture(
  options: { readonly policy?: boolean } = {},
): Promise<GuardFixture> {
  const installs = await claudeHookInstallFixture(fixtureRoots);
  const workspace = join(installs.root, "workspace");
  const personal = join(workspace, "personal-projects");
  const work = join(workspace, "work");
  await mkdir(personal, { recursive: true });
  await mkdir(work);
  if (options.policy !== false) {
    await writeClaudeHookRoutingPolicy(
      installs.stateDirectory,
      {
        format: "memory-cortex/claude-hook-routing",
        version: 1,
        revision: 1,
        rules: [
          { root: personal, installId: "personal" },
          { root: work, installId: "work" },
        ],
      },
      new Set(["personal", "work"]),
    );
  }
  return {
    root: installs.root,
    stateDirectory: installs.stateDirectory,
    workspace,
    personal,
    work,
    sessionId: "guard-session",
    installs,
  };
}

function route(installId: string): {
  readonly status: "route";
  readonly installId: string;
} {
  return { status: "route", installId };
}

async function decide(
  fixture: GuardFixture,
  hookEventName: string,
  resolution: Parameters<typeof decideClaudeHookSession>[0]["resolution"],
): ReturnType<typeof decideClaudeHookSession> {
  return decideClaudeHookSession({
    stateDirectory: fixture.stateDirectory,
    sessionId: fixture.sessionId,
    hookEventName,
    policyRevision: 1,
    resolution,
  });
}

async function admit(
  fixture: GuardFixture,
  options: {
    readonly installId: string;
    readonly cwd: unknown;
    readonly sessionId?: string;
  },
): ReturnType<typeof admitClaudeHookInvocation> {
  return admitClaudeHookInvocation({
    stateDirectory: fixture.stateDirectory,
    claudeSettingsPath: fixture.installs.claudeSettingsPath,
    candidateInstallId: options.installId,
    configInstallId: options.installId,
    payload: {
      session_id: options.sessionId ?? fixture.sessionId,
      hook_event_name: "SessionStart",
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    },
  });
}

async function storeEntries(
  stateDirectory: string,
  suffix: string,
): Promise<readonly string[]> {
  const names = await readdir(claudeHookSessionStorePath(stateDirectory)).catch(
    () => [] as string[],
  );
  return names.filter((name) => name.endsWith(suffix));
}

function hookConfig(dataRoot: string): InstalledLocalRuntimeConfig {
  return {
    format: "memory-cortex/local-runtime-config",
    version: 1,
    installId: "personal",
    profile: "exact-only",
    dataRoot,
    createdAt: "2035-06-07T08:09:10.000Z",
    spaces: [
      {
        key: "space-1",
        displayName: "Space 1",
        spaceId: `spc-v1:${"1".repeat(64)}`,
      },
    ],
    clients: ["claude-code"],
    transcriptRoots: [],
    folders: [],
  };
}

class CollectingWritable extends Writable {
  readonly #chunks: Buffer[] = [];

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.#chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    callback();
  }

  text(): string {
    return Buffer.concat(this.#chunks).toString("utf8");
  }
}
