import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { URL } from "node:url";

const outputDirectory = new URL("../dist/", import.meta.url);

await rm(outputDirectory, { force: true, recursive: true });

const compiler = spawn("tsc", ["-p", "tsconfig.json"], {
  cwd: new URL("../", import.meta.url),
  stdio: "inherit",
});

const exitCode = await new Promise((resolve, reject) => {
  compiler.once("error", reject);
  compiler.once("exit", (code, signal) => {
    if (signal !== null) {
      reject(new Error(`TypeScript compiler terminated by ${signal}`));
      return;
    }
    resolve(code ?? 1);
  });
});

if (exitCode !== 0) process.exitCode = exitCode;
