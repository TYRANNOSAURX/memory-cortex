import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const workspace = resolve(import.meta.dirname, "../..");
const temporary = await mkdtemp(
  join(tmpdir(), "memory-cortex-phase42-release-candidate-"),
);
const packDirectory = join(temporary, "package");

assertNode22();

try {
  await mkdir(packDirectory, { recursive: true, mode: 0o700 });
  run("corepack", [
    "pnpm",
    "--filter",
    "memory-cortex",
    "pack",
    "--pack-destination",
    packDirectory,
  ]);
  const archive = await singleArchive(packDirectory);
  const archiveBytes = await readFile(archive);
  const packageMetadata = JSON.parse(
    await readFile(join(workspace, "packages/cli/package.json"), "utf8"),
  );
  const source = sourceIdentity();
  const passes = [];

  for (const pass of [1, 2]) {
    const passRoot = join(temporary, `pass-${String(pass)}`);
    const lifecycle = await exactOnlyLifecycle({
      archive,
      pass,
      passRoot,
    });
    const sourceGates = sourceGatePass(pass);
    passes.push({ pass, lifecycle, sourceGates });
  }

  process.stdout.write(
    `${JSON.stringify({
      result: "local-source-evidence-passed",
      phase42Decision: "no-go",
      reason:
        "The same-host temporary-root drills passed, but required immutable clean-machine, Linux, cloud, live-provider, and real prior-RC cells remain unproven.",
      candidate: {
        sourceCommit: source.commit,
        sourceTreeClean: source.clean,
        package: packageMetadata.name,
        version: packageMetadata.version,
        archive: basename(archive),
        sha256: createHash("sha256").update(archiveBytes).digest("hex"),
        archivedAsRc1Evidence: false,
      },
      environment: {
        node: process.version,
        platform: platform(),
        architecture: arch(),
        cleanEnvironmentKind: "fresh-temporary-roots-on-one-host",
        immutable: false,
      },
      passes,
      externalNoGoCells: [
        "fresh-macos-arm64-clean-machine-twice",
        "fresh-linux-x64-clean-machine-twice",
        "local-ollama-with-downloaded-models-on-supported-clean-platforms",
        "local-codex-hybrid-with-existing-login-on-supported-clean-platforms",
        "fresh-independent-cloudflare-account-and-zone-twice",
        "live-launch-connector-sandboxes-twice",
        "live-codex-claude-desktop-cursor-client-execution-twice",
        "real-prior-rc-upgrade-and-rollback",
        "rc1-binary-database-core-backup-and-local-snapshot-archive",
      ],
    })}\n`,
  );
} finally {
  await rm(temporary, { recursive: true, force: true });
}

async function exactOnlyLifecycle({ archive, pass, passRoot }) {
  const installRoot = join(passRoot, "installed-package");
  const home = join(passRoot, "home");
  const blocker = join(passRoot, "phase42-network-blocker.cjs");
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeNetworkBlocker(blocker);
  run("npm", [
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--prefix",
    installRoot,
    archive,
  ]);

  const binary = join(
    installRoot,
    "node_modules",
    "memory-cortex",
    "dist",
    "bin.js",
  );
  const environment = runtimeEnvironment(home, blocker);
  const installId = `phase42-pass-${String(pass)}`;
  const initialized = cli(
    binary,
    [
      "init",
      "local",
      "--install-id",
      installId,
      "--profile",
      "exact-only",
      "--space",
      "Alpha",
      "--space",
      "Beta",
      "--client",
      "generic-mcp",
      "--yes",
    ],
    environment,
  );
  assertMatch(initialized, {
    ok: true,
    command: "init",
    mode: "local",
    status: "installed",
    profile: "exact-only",
  });
  const registrations = initialized.manualMcpRegistrations;
  assert(
    Array.isArray(registrations) && registrations.length === 2,
    "exact-only init did not emit two generic MCP registrations",
  );

  const alpha = registration(registrations, "space-1");
  const beta = registration(registrations, "space-2");
  const alphaMarker = `phase forty two alpha marker pass ${word(pass)}`;
  const betaMarker = `phase forty two beta marker pass ${word(pass)}`;
  const postUpdateMarker = `phase forty two post update pass ${word(pass)}`;
  remember(alpha, environment, alphaMarker);
  remember(beta, environment, betaMarker);
  expectSearch(alpha, environment, alphaMarker, true);
  expectSearch(alpha, environment, betaMarker, false);
  expectSearch(beta, environment, betaMarker, true);
  expectSearch(beta, environment, alphaMarker, false);

  const doctor = cli(
    binary,
    ["doctor", "local", "--install-id", installId],
    environment,
  );
  assertMatch(doctor, { ok: true, command: "doctor", mode: "local" });
  assert(
    doctor.report?.status === "healthy",
    "local doctor did not report a healthy installation",
  );
  const verifiedBefore = cli(
    binary,
    ["verify", "local", "--install-id", installId],
    environment,
  );
  assertMatch(verifiedBefore, {
    ok: true,
    command: "verify",
    status: "healthy",
  });

  const snapshot = join(passRoot, "pre-update-snapshot");
  const backup = cli(
    binary,
    ["backup", "local", "--install-id", installId, "--to", snapshot],
    environment,
  );
  assertMatch(backup, {
    ok: true,
    command: "backup",
    status: "created-and-verified",
  });

  const updated = cli(
    binary,
    ["update", "local", "--install-id", installId],
    environment,
  );
  assertMatch(updated, {
    ok: true,
    command: "update",
    status: "healthy",
  });
  remember(alpha, environment, postUpdateMarker, {
    entityId: "phase42-post-update",
  });
  expectSearch(alpha, environment, postUpdateMarker, true);

  const inactiveRestore = join(passRoot, "inactive-restore");
  const restored = cli(
    binary,
    ["restore", "local", "--from", snapshot, "--to", inactiveRestore],
    environment,
  );
  assertMatch(restored, {
    ok: true,
    command: "restore",
    status: "restored-to-new-root",
    activeDataModified: false,
    requiresProjectionReconcile: true,
  });

  const corruption = await corruptedSnapshotDrill({
    binary,
    environment,
    passRoot,
    snapshot,
  });
  const partialInstall = await partialInstallDrill({
    binary,
    blocker,
    passRoot,
    pass,
  });

  const uninstalled = cli(
    binary,
    ["uninstall", "local", "--install-id", installId, "--yes"],
    environment,
  );
  assertMatch(uninstalled, {
    ok: true,
    command: "uninstall",
    status: "uninstalled",
    dataPreserved: true,
    configPreserved: true,
  });
  const stateDirectory = join(home, ".memory-cortex");
  const configPath = join(stateDirectory, `${installId}.local.json`);
  await access(configPath);
  await access(initialized.dataRoot);
  assert(
    !(await exists(join(stateDirectory, "local-runtime", installId))),
    "uninstall left the owned durable runtime directory",
  );

  await unlink(configPath);
  const rollbackRoot = join(passRoot, "rollback-activation");
  const rollbackPreview = cli(
    binary,
    [
      "restore",
      "local",
      "--from",
      snapshot,
      "--to",
      rollbackRoot,
      "--activate",
    ],
    environment,
  );
  assertMatch(rollbackPreview, {
    ok: true,
    command: "restore",
    status: "activation-approval-required",
    activeDataModified: false,
  });
  const approval = rollbackPreview.activation?.approveWith;
  assert(
    typeof approval === "string" && /^[a-f0-9]{64}$/u.test(approval),
    "rollback activation did not return a content-bound approval",
  );
  const activated = cli(
    binary,
    [
      "restore",
      "local",
      "--from",
      snapshot,
      "--to",
      rollbackRoot,
      "--activate",
      "--approve",
      approval,
      "--yes",
    ],
    environment,
  );
  assertMatch(activated, {
    ok: true,
    command: "restore",
    status: "activated",
    projectionReconciled: true,
    activationState: "complete",
  });
  const rollbackRegistrations = activated.manualMcpRegistrations;
  assert(
    Array.isArray(rollbackRegistrations) && rollbackRegistrations.length === 2,
    "activated backup did not restore MCP registrations",
  );
  const rolledBackAlpha = registration(rollbackRegistrations, "space-1");
  const rolledBackBeta = registration(rollbackRegistrations, "space-2");
  expectSearch(rolledBackAlpha, environment, alphaMarker, true);
  expectSearch(rolledBackAlpha, environment, betaMarker, false);
  expectSearch(rolledBackBeta, environment, betaMarker, true);
  expectSearch(rolledBackAlpha, environment, postUpdateMarker, false);

  const finalVerify = cli(
    binary,
    ["verify", "local", "--install-id", installId],
    environment,
  );
  assertMatch(finalVerify, {
    ok: true,
    command: "verify",
    status: "healthy",
  });
  const finalUninstall = cli(
    binary,
    ["uninstall", "local", "--install-id", installId, "--yes"],
    environment,
  );
  assertMatch(finalUninstall, {
    ok: true,
    command: "uninstall",
    status: "uninstalled",
  });
  assert(
    !(await exists(join(stateDirectory, "local-runtime", installId))),
    "rollback uninstall left the owned durable runtime directory",
  );

  return {
    packageInstall: "passed",
    init: "passed",
    mcpWriteRead: "passed",
    doctor: "passed",
    verify: "passed-twice",
    update: "passed",
    backup: {
      status: "passed",
      files: backup.files,
      bytes: backup.bytes,
    },
    inactiveRestore: {
      status: "passed",
      files: restored.files,
      bytes: restored.bytes,
    },
    corruptedBackup: corruption,
    partialInstall,
    crossSpaceIdenticalEntity: "passed",
    sameBuildBackupActivationRollback: "passed",
    realPriorRcRollback: "unproven-no-go",
    networkOutage: {
      status: "passed-at-node-api-boundary",
      scope:
        "fetch, net.connect/createConnection, tls.connect, and http/https request/get were blocked; this is not kernel network isolation",
    },
    uninstallResidue: {
      ownedRuntimeRemoved: true,
      documentedDataPreserved: true,
      documentedConfigPreserved: true,
    },
  };
}

function sourceGatePass(pass) {
  const rapid = run(
    "corepack",
    [
      "pnpm",
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.config.ts",
      "packages/core/test/reconcile-service.test.ts",
      "--testNamePattern",
      "twenty concurrent calls produce one embed and vector mutation per generation|rapid repeated schedules converge on only the newest generation",
    ],
    { capture: true },
  );
  const offline = parseJsonLine(
    run(process.execPath, ["scripts/acceptance/local-offline-smoke.mjs"], {
      capture: true,
    }),
  );
  const mcpClients = parseJsonLine(
    run(process.execPath, ["scripts/acceptance/mcp-client-smoke.mjs"], {
      capture: true,
    }),
  );
  const upgrade = parseJsonLine(
    run(
      process.execPath,
      ["scripts/acceptance/phase36-upgrade-rehearsal.mjs"],
      {
        capture: true,
      },
    ),
  );
  const largeRestore = parseJsonLine(
    run(
      process.execPath,
      ["--expose-gc", "scripts/acceptance/local-backup-bounded-memory.mjs"],
      { capture: true, maxBuffer: 64 * 1_024 * 1_024 },
    ),
  );

  assert(
    rapid.includes("2 passed"),
    `rapid reconciler source gate did not pass on run ${String(pass)}`,
  );
  assert(
    offline.mode === "fully-local" && offline.secretCanary === "absent",
    `offline secret-canary gate did not pass on run ${String(pass)}`,
  );
  assert(
    mcpClients.genericMcp === "passed",
    `MCP config smoke did not pass on run ${String(pass)}`,
  );
  assert(
    upgrade.result === "passed",
    `upgrade rehearsal did not pass on run ${String(pass)}`,
  );
  assert(
    largeRestore.logicalCorpusMiB >= 512 &&
      largeRestore.wholeCorpusBuffered === false,
    `large restore did not pass on run ${String(pass)}`,
  );

  return {
    rapidReconciler: "passed-two-targeted-tests",
    fullyLocalLoopbackOnly: offline,
    mcpClientConfigSmoke: mcpClients,
    sourceFormatUpgradeRollback: {
      result: upgrade.result,
      spaces: upgrade.spaces,
      facts: upgrade.facts,
      chainHeadsRetained: upgrade.chainHeadsRetained,
      provenanceRetained: upgrade.provenanceRetained,
      connectorCheckpointsRetained: upgrade.connectorCheckpointsRetained,
      persistedMigrationCatalogValidated:
        upgrade.persistedMigrationCatalogValidated,
      realPriorRcArtifact: false,
    },
    largeRestore: {
      logicalCorpusMiB: largeRestore.logicalCorpusMiB,
      snapshotFiles: largeRestore.snapshotFiles,
      rssGrowthMiB: largeRestore.rssGrowthMiB,
      rssBudgetMiB: largeRestore.rssBudgetMiB,
      wholeCorpusBuffered: largeRestore.wholeCorpusBuffered,
    },
  };
}

async function corruptedSnapshotDrill({
  binary,
  environment,
  passRoot,
  snapshot,
}) {
  const corrupted = join(passRoot, "corrupted-snapshot");
  const target = join(passRoot, "corrupted-restore-must-not-exist");
  await cp(snapshot, corrupted, { recursive: true, preserveTimestamps: true });
  const canonical = join(corrupted, "cortex.sqlite");
  const bytes = await readFile(canonical);
  assert(bytes.length > 0, "snapshot canonical database was empty");
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  await writeFile(canonical, bytes, { mode: 0o600 });
  const failure = cliFailure(
    binary,
    ["restore", "local", "--from", corrupted, "--to", target],
    environment,
  );
  assert(
    failure.ok === false && typeof failure.code === "string",
    "corrupted snapshot did not return a fixed CLI error",
  );
  assert(!(await exists(target)), "corrupted restore published a target root");
  return { status: "rejected-before-publish", code: failure.code };
}

async function partialInstallDrill({ binary, blocker, passRoot, pass }) {
  const home = join(passRoot, "partial-install-home");
  const installId = `partial-${String(pass)}`;
  const finalRuntime = join(home, ".memory-cortex", "local-runtime", installId);
  const sentinel = join(finalRuntime, "operator-owned-sentinel.txt");
  await mkdir(finalRuntime, { recursive: true, mode: 0o700 });
  await writeFile(sentinel, "must-not-be-adopted-or-deleted", { mode: 0o600 });
  const failure = cliFailure(
    binary,
    [
      "init",
      "local",
      "--install-id",
      installId,
      "--profile",
      "exact-only",
      "--client",
      "generic-mcp",
      "--yes",
    ],
    runtimeEnvironment(home, blocker),
  );
  assert(
    failure.code === "client-config-conflict",
    "partial final runtime was not rejected as an ownership conflict",
  );
  assert(
    (await readFile(sentinel, "utf8")) === "must-not-be-adopted-or-deleted",
    "partial-install rejection mutated the unowned final runtime",
  );
  return {
    status: "rejected-fail-closed",
    code: failure.code,
    unownedSentinelPreserved: true,
  };
}

function remember(
  registrationValue,
  environment,
  content,
  { entityId = "phase42-shared-entity" } = {},
) {
  const responses = mcp(registrationValue, environment, [
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "memory.remember",
        arguments: {
          entityId,
          path: "/phase42/release-candidate",
          attribute: "marker",
          content,
        },
      },
    },
  ]);
  const response = responses.find(({ id }) => id === 2);
  assert(
    response?.result?.structuredContent?.ok === true,
    "MCP remember failed",
  );
}

function expectSearch(registrationValue, environment, query, expected) {
  const responses = mcp(registrationValue, environment, [
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "memory.search",
        arguments: { query, limit: 10 },
      },
    },
  ]);
  const response = responses.find(({ id }) => id === 3);
  const serialized = JSON.stringify(response?.result?.structuredContent ?? {});
  if (expected) {
    assert(serialized.includes(query), `MCP search did not return ${query}`);
  } else {
    assert(!serialized.includes(query), `MCP search crossed a space boundary`);
  }
}

function mcp(registrationValue, environment, requests) {
  const input = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "phase42-rc", version: "1" },
      },
    },
    {
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {},
    },
    ...requests,
  ];
  const result = spawnSync(registrationValue.command, registrationValue.args, {
    cwd: workspace,
    env: environment,
    encoding: "utf8",
    input: `${input.map((message) => JSON.stringify(message)).join("\n")}\n`,
    maxBuffer: 16 * 1_024 * 1_024,
  });
  if (result.status !== 0 || result.stderr !== "") {
    throw new Error(
      `MCP proxy failed: ${JSON.stringify({
        status: result.status,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
      })}`,
    );
  }
  return result.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function registration(registrations, spaceKey) {
  const value = registrations.find(
    ({ name }) => name === `memory-cortex-${spaceKey}`,
  );
  assert(
    typeof value?.command === "string" && Array.isArray(value.args),
    `missing MCP registration for ${spaceKey}`,
  );
  return value;
}

function cli(binary, args, environment) {
  const result = invokeCli(binary, args, environment);
  if (result.status !== 0 || result.stderr !== "") {
    throw new Error(`CLI ${args.join(" ")} failed: ${JSON.stringify(result)}`);
  }
  return parseJsonLine(result.stdout);
}

function cliFailure(binary, args, environment) {
  const result = invokeCli(binary, args, environment);
  if (result.status === 0 || result.stderr !== "") {
    throw new Error(
      `CLI ${args.join(" ")} did not fail cleanly: ${JSON.stringify(result)}`,
    );
  }
  return parseJsonLine(result.stdout);
}

function invokeCli(binary, args, environment) {
  const result = spawnSync(process.execPath, [binary, ...args], {
    cwd: workspace,
    env: environment,
    encoding: "utf8",
    maxBuffer: 16 * 1_024 * 1_024,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function runtimeEnvironment(home, blocker) {
  const nodeOptions = [
    process.env["NODE_OPTIONS"],
    `--require=${blocker}`,
  ].filter(Boolean);
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    NODE_OPTIONS: nodeOptions.join(" "),
  };
}

async function writeNetworkBlocker(path) {
  const source = `
const { syncBuiltinESMExports } = require("node:module");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const tls = require("node:tls");
function blocked() {
  const error = new Error("phase42-network-blocked");
  error.code = "PHASE42_NETWORK_BLOCKED";
  throw error;
}
net.connect = blocked;
net.createConnection = blocked;
tls.connect = blocked;
http.request = blocked;
http.get = blocked;
https.request = blocked;
https.get = blocked;
globalThis.fetch = async function blockedFetch() { return blocked(); };
syncBuiltinESMExports();
`;
  await writeFile(path, source, { mode: 0o600 });
  await chmod(path, 0o600);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: workspace,
    env: process.env,
    encoding: "utf8",
    maxBuffer: options.maxBuffer ?? 32 * 1_024 * 1_024,
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} failed with status ${String(result.status)}: ${result.stderr.trim()}`,
    );
  }
  return options.capture ? result.stdout : "";
}

function sourceIdentity() {
  const commit = run("git", ["rev-parse", "HEAD"], { capture: true }).trim();
  const status = run("git", ["status", "--porcelain"], {
    capture: true,
  });
  return { commit, clean: status.trim().length === 0 };
}

async function singleArchive(directory) {
  const archives = (await readdir(directory)).filter((name) =>
    name.endsWith(".tgz"),
  );
  assert(archives.length === 1, "expected exactly one CLI package archive");
  return join(directory, archives[0]);
}

function assertMatch(value, expected) {
  for (const [key, wanted] of Object.entries(expected)) {
    assert(
      value?.[key] === wanted,
      `expected ${key}=${JSON.stringify(wanted)}, received ${JSON.stringify(value?.[key])}`,
    );
  }
}

function parseJsonLine(value) {
  const lines = value.trim().split("\n").filter(Boolean);
  assert(lines.length === 1, "expected one JSON output line");
  return JSON.parse(lines[0]);
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function word(value) {
  return { 1: "one", 2: "two" }[value] ?? String(value);
}

function assertNode22() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  assert(
    major === 22 && minor >= 13,
    `Phase 4.2 must run under Node >=22.13.0 <23; received ${process.version}`,
  );
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
