import { createHash } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  completeLocalRestoreActivation,
  createLocalRestoreActivation,
  localRestoreActivationPath,
  markLocalRestoreCredentialsReset,
  readLocalRestoreActivation,
  requireMatchingActivation,
  type LocalRestoreActivationBinding,
} from "../src/local-restore-activation.js";

const roots: string[] = [];
const APPROVAL = "a".repeat(64);

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("local restore activation journal", () => {
  it("recovers the atomic hard-link publish crash window", async () => {
    const fixture = await createFixture();
    const abandonedPartial = join(
      fixture.state,
      `${stagePrefix(fixture.path)}00000000-0000-4000-8000-000000000000.create`,
    );
    await writeFile(abandonedPartial, "partial", { mode: 0o600 });
    await createLocalRestoreActivation(
      fixture.path,
      fixture.binding,
      new Date("2032-03-04T05:06:07.000Z"),
      () => "11111111-2222-4333-8444-555555555555",
    );
    const interruptedCreateLink = join(
      fixture.state,
      `${stagePrefix(fixture.path)}aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.create`,
    );
    await link(fixture.path, interruptedCreateLink);
    expect((await lstat(fixture.path)).nlink).toBe(2);

    await expect(
      readLocalRestoreActivation(fixture.path),
    ).resolves.toMatchObject({
      activationId: "11111111-2222-4333-8444-555555555555",
      status: "activating",
    });
    expect((await lstat(fixture.path)).nlink).toBe(1);
    expect(await readdir(fixture.state)).not.toContain(
      basename(interruptedCreateLink),
    );
    expect(await readdir(fixture.state)).toContain(basename(abandonedPartial));
  });

  it("retains a completed exact-binding receipt for acknowledged replay", async () => {
    const fixture = await createFixture();
    let state = await createLocalRestoreActivation(
      fixture.path,
      fixture.binding,
      new Date("2032-03-04T05:06:07.000Z"),
      () => "11111111-2222-4333-8444-555555555555",
    );
    state = await markLocalRestoreCredentialsReset(fixture.path, state);
    state = await completeLocalRestoreActivation(fixture.path, state);
    expect(state).toMatchObject({
      credentialsReset: true,
      status: "complete",
    });
    await expect(
      completeLocalRestoreActivation(fixture.path, state),
    ).resolves.toEqual(state);
    await expect(
      requireMatchingActivation(fixture.path, fixture.binding),
    ).resolves.toEqual(state);

    await expect(
      requireMatchingActivation(fixture.path, {
        ...fixture.binding,
        targetRoot: join(fixture.root, "different-target"),
      }),
    ).rejects.toMatchObject({ code: "restore-consent-drift" });
  });

  it("uses the full approval digest without exceeding filesystem name limits", async () => {
    const fixture = await createFixture();
    const installId = `i${"n".repeat(127)}`;
    const path = localRestoreActivationPath(fixture.state, installId, APPROVAL);
    expect(basename(path)).toContain(APPROVAL);
    expect(Buffer.byteLength(basename(path), "utf8")).toBeLessThanOrEqual(255);
    await expect(
      createLocalRestoreActivation(
        path,
        { ...fixture.binding, installId },
        new Date("2032-03-04T05:06:07.000Z"),
      ),
    ).resolves.toMatchObject({ installId });
  });
});

async function createFixture(): Promise<{
  readonly root: string;
  readonly state: string;
  readonly path: string;
  readonly binding: LocalRestoreActivationBinding;
}> {
  const root = await mkdtemp(join(tmpdir(), "memory-cortex-activation-state-"));
  roots.push(root);
  await chmod(root, 0o700);
  const state = join(root, "state");
  await mkdir(state, { mode: 0o700 });
  const binding: LocalRestoreActivationBinding = {
    installId: "local",
    snapshotRoot: join(root, "snapshot"),
    targetRoot: join(root, "target"),
    approvalDigest: APPROVAL,
    configSha256: "b".repeat(64),
    snapshotIdentitySha256: "c".repeat(64),
  };
  return {
    root,
    state,
    binding,
    path: localRestoreActivationPath(state, "local", APPROVAL),
  };
}

function stagePrefix(path: string): string {
  return `.restore-activation-${createHash("sha256")
    .update(path, "utf8")
    .digest("hex")
    .slice(0, 32)}.`;
}
