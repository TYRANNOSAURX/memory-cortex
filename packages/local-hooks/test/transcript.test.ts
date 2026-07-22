import {
  chmod,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  LocalHookError,
  defaultClaudeTranscriptRoots,
  readSanitizedClaudeTranscript,
} from "../src/index.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

describe("secure local transcript intake", () => {
  it("cleans and quarantines transcript turns before returning source text", async () => {
    const root = await temporaryRoot();
    const path = join(root, "session.jsonl");
    const secret = privateKey();
    await privateTranscript(path, [
      turn("user", "Keep the launch window on Tuesday"),
      turn("assistant", "The launch window is Tuesday"),
      turn("user", secret),
    ]);

    const source = await readSanitizedClaudeTranscript(path, {
      allowedRoots: [root],
    });
    expect(source).toContain("User: Keep the launch window on Tuesday");
    expect(source).toContain("Assistant: The launch window is Tuesday");
    expect(source).not.toContain(secret);
    expect(source).not.toContain("PRIVATE KEY");
  });

  it("refuses symlinks, non-private modes, and path replacement races", async () => {
    const root = await temporaryRoot();
    const target = join(root, "target.jsonl");
    const link = join(root, "link.jsonl");
    await privateTranscript(target, [turn("user", "safe")]);
    await symlink(target, link);
    await expect(
      readSanitizedClaudeTranscript(link, { allowedRoots: [root] }),
    ).rejects.toMatchObject({ code: "transcript-refused" });

    await chmod(target, 0o644);
    await expect(
      readSanitizedClaudeTranscript(target, { allowedRoots: [root] }),
    ).rejects.toBeInstanceOf(LocalHookError);
    await chmod(target, 0o600);

    const moved = join(root, "moved.jsonl");
    await expect(
      readSanitizedClaudeTranscript(target, {
        allowedRoots: [root],
        async afterDescriptorOpened() {
          await rename(target, moved);
          await privateTranscript(target, [turn("user", "replacement")]);
        },
      }),
    ).rejects.toMatchObject({ code: "transcript-refused" });
  });

  it("root-fences canonical paths and includes CLAUDE_CONFIG_DIR defaults", async () => {
    const root = await temporaryRoot();
    const approved = join(root, "approved", "projects");
    await mkdir(approved, { mode: 0o700, recursive: true });
    const inside = join(approved, "inside.jsonl");
    const outside = join(root, "outside.jsonl");
    await privateTranscript(inside, [turn("user", "inside")]);
    await privateTranscript(outside, [turn("user", "outside")]);

    await expect(
      readSanitizedClaudeTranscript(inside, { allowedRoots: [approved] }),
    ).resolves.toContain("inside");
    await expect(
      readSanitizedClaudeTranscript(outside, { allowedRoots: [approved] }),
    ).rejects.toMatchObject({ code: "transcript-refused" });
    expect(
      defaultClaudeTranscriptRoots({
        homeDirectory: join(root, "home"),
        claudeConfigDirectory: join(root, "claude-config"),
      }),
    ).toEqual([
      join(root, "home", ".claude", "projects"),
      join(root, "claude-config", "projects"),
    ]);
  });
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-local-hook-file-"));
  roots.push(root);
  return root;
}

async function privateTranscript(
  path: string,
  lines: readonly string[],
): Promise<void> {
  await writeFile(path, `${lines.join("\n")}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
}

function turn(role: "assistant" | "user", text: string): string {
  return JSON.stringify({
    type: role,
    ...(role === "user" ? { userType: "external" } : {}),
    message: { role, content: text },
  });
}

function privateKey(): string {
  return [
    "-----BEGIN ",
    "PRIVATE KEY-----",
    "A".repeat(96),
    "-----END ",
    "PRIVATE KEY-----",
  ].join("");
}
