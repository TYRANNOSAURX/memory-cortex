#!/usr/bin/env node

import { access, readFile, readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const markdownFiles = await collectMarkdown(root);
const failures = [];

for (const file of markdownFiles) {
  const source = await readFile(file, "utf8");
  const withoutFences = source.replace(/```[\s\S]*?```/gu, "");
  const targets = new Set();
  for (const match of withoutFences.matchAll(
    /!?\[[^\]]*\]\((<[^>]+>|[^\s)]+)(?:\s+[^)]*)?\)/gu,
  )) {
    targets.add(match[1]);
  }
  for (const match of withoutFences.matchAll(
    /^\s*\[[^\]]+\]:\s*(<[^>]+>|\S+)/gmu,
  )) {
    targets.add(match[1]);
  }

  for (const rawTarget of targets) {
    const target = rawTarget.replace(/^<|>$/gu, "");
    if (
      target.length === 0 ||
      target.startsWith("#") ||
      target.startsWith("//") ||
      /^[a-z][a-z0-9+.-]*:/iu.test(target)
    ) {
      continue;
    }
    const pathOnly = target.split("#", 1)[0].split("?", 1)[0];
    if (pathOnly.length === 0) continue;
    let decoded;
    try {
      decoded = decodeURIComponent(pathOnly);
    } catch {
      failures.push({ file, target, reason: "invalid URL encoding" });
      continue;
    }
    const destination = decoded.startsWith("/")
      ? resolve(root, `.${decoded}`)
      : resolve(dirname(file), decoded);
    try {
      await access(destination);
    } catch {
      failures.push({ file, target, reason: "target not found" });
    }
  }
}

if (failures.length > 0) {
  for (const failure of failures) {
    const relative = failure.file.slice(root.length + 1);
    process.stderr.write(
      `markdown-links: ${relative} -> ${failure.target} (${failure.reason})\n`,
    );
  }
  process.exit(1);
}

process.stdout.write(
  `markdown-links: ${markdownFiles.length} Markdown files checked\n`,
);

async function collectMarkdown(directory) {
  const ignored = new Set([
    ".git",
    ".build",
    "coverage",
    "dist",
    "node_modules",
  ]);
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || ignored.has(entry.name)) continue;
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await collectMarkdown(path)));
    else if (entry.isFile() && entry.name.endsWith(".md")) files.push(path);
  }
  return files.sort();
}
