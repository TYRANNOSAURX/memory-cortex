import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const packageRoot = resolve(import.meta.dirname, "..");

describe("local hook import boundary", () => {
  it("contains no CLI, cloud, listener, or network transport import", async () => {
    const files = (
      await readdir(resolve(packageRoot, "src"), { recursive: true })
    ).filter((file) => file.endsWith(".ts"));
    const sources = await Promise.all(
      files.map((file) => readFile(resolve(packageRoot, "src", file), "utf8")),
    );
    const joined = sources.join("\n");
    expect(joined).not.toMatch(
      /@memory-cortex\/(?:adapters-cloudflare|cli|cloud-runtime)/u,
    );
    expect(joined).not.toMatch(
      /from ["'](?:node:)?(?:http|https|net|tls|dgram)["']/u,
    );
    expect(joined).not.toMatch(/StreamableHttp|streamable-http/u);

    const packageJson = JSON.parse(
      await readFile(resolve(packageRoot, "package.json"), "utf8"),
    ) as { readonly dependencies?: Readonly<Record<string, string>> };
    expect(Object.keys(packageJson.dependencies ?? {})).not.toEqual(
      expect.arrayContaining([
        "@memory-cortex/adapters-cloudflare",
        "@memory-cortex/cli",
        "@memory-cortex/cloud-runtime",
      ]),
    );
  });
});
