#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";

const options = parseArguments(process.argv.slice(2));
const denylist = await loadDenylist(options.denylist);
let found = false;

for (const file of await listFiles(resolve(options.target))) {
  const bytes = await readFile(file);
  if (bytes.includes(0)) continue;
  if (containsNormalizedEntry(bytes.toString("utf8"), denylist)) {
    process.stderr.write(
      `zero-trace: normalized private fragment in ${file}\n`,
    );
    found = true;
  }
}

if (options.history) {
  const history = spawnSync(
    "git",
    ["log", "--all", "--root", "--format=fuller", "--patch", "--no-ext-diff"],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  if (history.status !== 0 || history.error !== undefined) {
    process.stderr.write("zero-trace: normalized Git history scan failed\n");
    process.exit(2);
  }
  if (containsNormalizedEntry(history.stdout, denylist)) {
    process.stderr.write(
      "zero-trace: normalized private fragment in reachable Git history\n",
    );
    found = true;
  }
}

process.exit(found ? 1 : 0);

function parseArguments(args) {
  const parsed = { denylist: "", target: ".", history: false };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--history") {
      parsed.history = true;
      continue;
    }
    if (argument === "--denylist" || argument === "--target") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) usage();
      parsed[argument.slice(2)] = value;
      index += 1;
      continue;
    }
    usage();
  }
  if (parsed.denylist.length === 0) usage();
  return parsed;
}

async function loadDenylist(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch {
    process.stderr.write("zero-trace: could not read normalized denylist\n");
    process.exit(2);
  }
  const entries = text
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map(normalize)
    .filter((entry) => entry.length >= 4);
  if (entries.length === 0) {
    process.stderr.write(
      "zero-trace: normalized denylist has no entries of four or more characters\n",
    );
    process.exit(2);
  }
  return [...new Set(entries)];
}

function containsNormalizedEntry(text, entries) {
  for (const line of text.split(/\r?\n/u)) {
    const normalized = normalize(line);
    if (entries.some((entry) => normalized.includes(entry))) return true;
  }
  return false;
}

function normalize(value) {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{Letter}\p{Number}]+/gu, "");
}

async function listFiles(root) {
  const info = await stat(root);
  if (info.isFile()) return [root];
  const files = [];
  await walk(root, files);
  return files;
}

async function walk(directory, files) {
  const ignored = new Set([
    ".git",
    ".build",
    "coverage",
    "dist",
    "node_modules",
  ]);
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink() || ignored.has(entry.name)) continue;
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) await walk(path, files);
    else if (entry.isFile()) files.push(path);
  }
}

function usage() {
  process.stderr.write(
    "usage: zero-trace-normalized.mjs --denylist FILE [--target PATH] [--history]\n",
  );
  process.exit(2);
}
