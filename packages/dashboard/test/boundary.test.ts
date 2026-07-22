import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const packageRoot = new URL("..", import.meta.url).pathname;

async function files(directory: string): Promise<readonly string[]> {
  const result: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...(await files(path)));
    else if (/\.(?:ts|tsx)$/.test(entry.name)) result.push(path);
  }
  return result;
}

describe("dashboard boundaries", () => {
  it("has no database, object store, connector credential, or runtime adapter imports", async () => {
    const source = (
      await Promise.all(
        (await files(join(packageRoot, "src"))).map((path) =>
          readFile(path, "utf8"),
        ),
      )
    ).join("\n");
    expect(source).not.toMatch(
      /@memory-cortex\/(?:adapters-|cloud-runtime|connector-host|connectors-|core|local-runtime|runtime-common)/,
    );
    expect(source).not.toMatch(
      /(?:better-sqlite3|sqlite-vec|from ["'](?:node:)?(?:fs|net|tls|child_process)["'])/,
    );
  });

  it("ships no browser telemetry, persistence, or client-selectable space", async () => {
    const browserFiles = [
      "src/App.tsx",
      "src/client.ts",
      "src/use-dashboard.ts",
      "src/components/DashboardShell.tsx",
      "src/components/SearchPlayground.tsx",
    ];
    const source = (
      await Promise.all(
        browserFiles.map((path) => readFile(join(packageRoot, path), "utf8")),
      )
    ).join("\n");
    expect(source).not.toMatch(
      /(?:localStorage|sessionStorage|sendBeacon|analytics|telemetry|spaceId)/,
    );
  });
});
