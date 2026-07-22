import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

const typescriptFiles = ["**/*.{ts,tsx,mts,cts}"];

const runtimeSpecificImports = [
  "node:*",
  "cloudflare:*",
  "@cloudflare/*",
  "@memory-cortex/adapters-*",
  "better-sqlite3",
  "bun:*",
  "child_process",
  "cluster",
  "dgram",
  "fs",
  "fs/*",
  "miniflare",
  "net",
  "os",
  "path",
  "process",
  "tls",
  "worker_threads",
  "wrangler",
];

export default tseslint.config(
  {
    ignores: [
      "**/coverage/**",
      "**/dist/**",
      "**/node_modules/**",
      "**/.wrangler/**",
      "packages/cloud-runtime/deployment/*.bundle.mjs",
    ],
  },
  eslint.configs.recommended,
  {
    files: ["**/*.{js,mjs,cjs}"],
    languageOptions: {
      globals: {
        console: "readonly",
        process: "readonly",
      },
    },
  },
  ...tseslint.configs.strict.map((config) => ({
    ...config,
    files: typescriptFiles,
  })),
  {
    files: typescriptFiles,
    rules: {
      "@typescript-eslint/no-empty-object-type": [
        "error",
        { allowInterfaces: "with-single-extends" },
      ],
    },
  },
  {
    files: [
      "**/*.{test,spec}.{ts,tsx,mts,cts}",
      "**/test/**/*.{ts,tsx,mts,cts}",
    ],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-unused-vars": "off",
    },
  },
  {
    files: [
      "packages/core/**/*.{ts,tsx,mts,cts}",
      "packages/contracts/**/*.{ts,tsx,mts,cts}",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: runtimeSpecificImports.map((group) => ({
            group: [group],
            message:
              "Core and contracts must remain runtime-neutral. Depend on a port instead.",
          })),
        },
      ],
    },
  },
  {
    files: ["packages/contracts/**/*.{ts,tsx,mts,cts}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...runtimeSpecificImports.map((group) => ({
              group: [group],
              message:
                "Contracts must remain runtime-neutral. Depend on a wire-safe abstraction instead.",
            })),
            {
              group: ["@memory-cortex/core", "@memory-cortex/core/*"],
              message: "Contracts may not depend on the application core.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/connector-sdk/src/**/*.{ts,tsx,mts,cts}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...runtimeSpecificImports.map((group) => ({
              group: [group],
              message:
                "The public connector SDK must remain a standalone runtime-neutral leaf package.",
            })),
            {
              group: ["@memory-cortex/*"],
              message:
                "The public connector SDK may not depend on another Memory Cortex package.",
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      "packages/connectors-*/*.{ts,tsx,mts,cts}",
      "packages/connectors-*/**/*.{ts,tsx,mts,cts}",
      "examples/connector-template/**/*.{ts,mts,mjs}",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@memory-cortex/adapters-*",
                "@memory-cortex/cloud-runtime",
                "@memory-cortex/conformance",
                "@memory-cortex/connector-host",
                "@memory-cortex/connectors-*",
                "@memory-cortex/contracts",
                "@memory-cortex/core",
                "@memory-cortex/installer",
                "@memory-cortex/local-connector-runtime",
                "@memory-cortex/local-runtime",
                "@memory-cortex/mcp",
                "@memory-cortex/runtime-common",
                "memory-cortex",
              ],
              message:
                "Connector packages may use only the public connector SDK and provider libraries.",
            },
          ],
        },
      ],
    },
  },
);
