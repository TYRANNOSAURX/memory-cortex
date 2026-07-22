import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { clearTimeout, setTimeout } from "node:timers";

const workspace = resolve(import.meta.dirname, "../..");
const binary = join(workspace, "packages", "cli", "dist", "bin.js");
const home = await mkdtemp(join(tmpdir(), "memory-cortex-client-smoke-"));
const installId = "client-smoke";
const environment = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: join(home, ".config"),
};

try {
  const initialized = invoke([
    "init",
    "local",
    "--install-id",
    installId,
    "--profile",
    "exact-only",
    "--space",
    "Client Smoke",
    "--client",
    "generic-mcp",
    "--yes",
  ]);
  const registrations = initialized.manualMcpRegistrations;
  assert(
    Array.isArray(registrations) && registrations.length === 1,
    "manual registration missing",
  );
  const registration = registrations[0];
  assertRegistration(registration);

  const clients = {
    generic: registration,
    claudeDesktop: {
      mcpServers: {
        [registration.name]: {
          command: registration.command,
          args: registration.args,
        },
      },
    },
    cursor: {
      mcpServers: {
        [registration.name]: {
          command: registration.command,
          args: registration.args,
        },
      },
    },
  };
  assertClientConfig(clients.claudeDesktop, registration);
  assertClientConfig(clients.cursor, registration);

  const genericResult = await protocolSmoke(registration);
  const claudeResult = await protocolSmoke(
    clients.claudeDesktop.mcpServers[registration.name],
  );
  const cursorResult = await protocolSmoke(
    clients.cursor.mcpServers[registration.name],
  );
  assert(
    genericResult.toolNames === claudeResult.toolNames &&
      genericResult.toolNames === cursorResult.toolNames,
    "client tool catalogs differ",
  );

  const verified = invoke(["verify", "local", "--install-id", installId]);
  assert(
    verified.status === "healthy",
    "client smoke installation is unhealthy",
  );
  process.stdout.write(
    `${JSON.stringify({
      protocol: genericResult.protocolVersion,
      tools: genericResult.toolCount,
      genericMcp: "passed",
      claudeDesktopConfig: "passed",
      cursorConfig: "passed",
      claudeCodeHooks: "separate-capability",
    })}\n`,
  );
} finally {
  try {
    invoke(["uninstall", "local", "--install-id", installId, "--yes"]);
  } catch {
    // The temporary home is removed even if initialization failed before ownership existed.
  }
  await rm(home, { recursive: true, force: true });
}

function invoke(args) {
  const result = spawnSync(process.execPath, [binary, ...args], {
    cwd: workspace,
    env: environment,
    encoding: "utf8",
    timeout: 30_000,
  });
  let output;
  try {
    output = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`CLI returned invalid JSON for ${args[0]}`, {
      cause: error,
    });
  }
  if (result.status !== 0 || result.stderr !== "" || output?.ok !== true) {
    throw new Error(
      `CLI ${args[0]} failed: ${JSON.stringify({
        status: result.status,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
      })}`,
    );
  }
  return output;
}

async function protocolSmoke(registration) {
  const child = spawn(registration.command, registration.args, {
    cwd: workspace,
    env: environment,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    if (stderr.length > 64_000) child.kill("SIGKILL");
  });
  lines.on("line", (line) => {
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      rejectAll(pending, new Error("MCP server emitted malformed JSON"));
      child.kill("SIGKILL");
      return;
    }
    if (
      value !== null &&
      typeof value === "object" &&
      Number.isSafeInteger(value.id)
    ) {
      const waiter = pending.get(value.id);
      if (waiter !== undefined) {
        pending.delete(value.id);
        waiter.resolve(value);
      }
    }
  });
  child.once("error", (error) => rejectAll(pending, error));
  child.once("exit", (code, signal) => {
    if (pending.size > 0) {
      rejectAll(
        pending,
        new Error(`MCP server exited early: ${code ?? signal}`),
      );
    }
  });

  let result;
  try {
    const initialized = await request(1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "memory-cortex-acceptance", version: "1.0.0" },
    });
    assert(initialized.error === undefined, "initialize returned an error");
    assert(
      initialized.result?.protocolVersion === "2025-11-25",
      "protocol negotiation failed",
    );
    notify("notifications/initialized", {});
    const ping = await request(2, "ping", {});
    assert(ping.error === undefined, "ping returned an error");
    const names = [];
    let cursor;
    let requestId = 3;
    do {
      const tools = await request(
        requestId,
        "tools/list",
        cursor === undefined ? {} : { cursor },
      );
      requestId += 1;
      assert(
        tools.error === undefined && Array.isArray(tools.result?.tools),
        "tools/list failed",
      );
      names.push(...tools.result.tools.map((tool) => tool?.name));
      cursor = tools.result.nextCursor;
      assert(
        cursor === undefined || typeof cursor === "string",
        "tools/list cursor invalid",
      );
    } while (cursor !== undefined);
    assert(
      names.every((name) => typeof name === "string"),
      "tool name invalid",
    );
    assert(
      names.includes("memory.health"),
      `health tool missing from ${names.join(",")}`,
    );
    const health = await request(requestId, "tools/call", {
      name: "memory.health",
      arguments: {},
    });
    assert(health.error === undefined, "health tool call failed");
    result = {
      protocolVersion: initialized.result.protocolVersion,
      toolCount: names.length,
      toolNames: [...names].sort().join(","),
    };
  } finally {
    child.stdin.end();
    await waitForExit(child, 5_000);
    lines.close();
  }
  if (stderr !== "") throw new Error("MCP server wrote unexpected stderr");
  return result;

  function notify(method, params) {
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`,
    );
  }

  function request(id, method, params) {
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP ${method} timed out`));
      }, 10_000);
      pending.set(id, {
        resolve(value) {
          clearTimeout(timer);
          resolve(value);
        },
        reject(error) {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
    );
    return response;
  }
}

function assertRegistration(value) {
  assert(value !== null && typeof value === "object", "registration invalid");
  assert(
    value.name === `memory-cortex-${installId}-space-1`,
    "registration name invalid",
  );
  assert(value.transport === "stdio", "registration transport invalid");
  assert(
    typeof value.command === "string" && value.command.startsWith("/"),
    "command is not absolute",
  );
  assert(
    Array.isArray(value.args) && value.args.length >= 6,
    "registration args invalid",
  );
  assert(
    value.args.every((item) => typeof item === "string"),
    "registration arg invalid",
  );
  assert(
    !("env" in value),
    "manual registration must not expose environment secrets",
  );
}

function assertClientConfig(value, registration) {
  const keys = Object.keys(value);
  assert(
    keys.length === 1 && keys[0] === "mcpServers",
    "client config shape invalid",
  );
  const server = value.mcpServers[registration.name];
  assert(server?.command === registration.command, "client command drifted");
  assert(
    JSON.stringify(server.args) === JSON.stringify(registration.args),
    "client args drifted",
  );
  assert(!("env" in server), "client config must not contain credentials");
}

function rejectAll(pending, error) {
  for (const waiter of pending.values()) waiter.reject(error);
  pending.clear();
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("MCP server did not close after EOF"));
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
