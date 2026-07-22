import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const packageRoot = resolve(import.meta.dirname, "..");

describe("local runtime import boundary", () => {
  it("contains no cloud adapter, cloud runtime, or network-listener import", async () => {
    const files = (
      await readdir(resolve(packageRoot, "src"), {
        recursive: true,
      })
    ).filter((file) => file.endsWith(".ts"));
    const sources = await Promise.all(
      files.map((file) => readFile(resolve(packageRoot, "src", file), "utf8")),
    );
    const joined = sources.join("\n");
    expect(joined).not.toMatch(
      /@memory-cortex\/(?:adapters-cloudflare|cloud-runtime)/u,
    );
    expect(joined).not.toMatch(/StreamableHttp|streamable-http/u);
    expect(joined).not.toMatch(/from ["']@memory-cortex\/mcp["']/u);
    const localMcpEntry = await readFile(
      resolve(packageRoot, "../mcp/src/local.ts"),
      "utf8",
    );
    expect(localMcpEntry).not.toMatch(
      /remote-proxy|streamable-http|transports\/index/u,
    );

    const packageJson = JSON.parse(
      await readFile(resolve(packageRoot, "package.json"), "utf8"),
    ) as { readonly dependencies?: Readonly<Record<string, string>> };
    expect(Object.keys(packageJson.dependencies ?? {})).not.toEqual(
      expect.arrayContaining([
        "@memory-cortex/adapters-cloudflare",
        "@memory-cortex/cloud-runtime",
      ]),
    );
  });
});
