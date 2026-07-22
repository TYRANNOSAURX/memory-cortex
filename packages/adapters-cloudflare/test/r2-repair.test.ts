import { createSpaceContext, type Clock } from "@memory-cortex/contracts";
import { describe, expect, it } from "vitest";

import {
  type R2BucketLike,
  type R2ListResultLike,
  type R2MultipartUploadLike,
  type R2ObjectBodyLike,
  type R2ObjectLike,
} from "../src/index.js";
import { R2BackupRepair } from "../src/r2-repair.js";

const NOW = Date.parse("2032-04-05T06:07:08.000Z");
const OLD = new Date(NOW - 86_400_000);
const RECENT = new Date(NOW - 1_000);

class FixedClock implements Clock {
  now(): Date {
    return new Date(NOW);
  }

  async sleep(): Promise<void> {}
}

class RepairBucket implements R2BucketLike {
  readonly objects = new Map<string, R2ObjectLike>();
  readonly deleted: string[] = [];

  head(key: string): Promise<R2ObjectLike | null> {
    return Promise.resolve(this.objects.get(key) ?? null);
  }

  get(): Promise<R2ObjectBodyLike | null> {
    return Promise.resolve(null);
  }

  put(): Promise<R2ObjectLike | null> {
    throw new Error("not used");
  }

  async delete(keys: string | readonly string[]): Promise<void> {
    for (const key of typeof keys === "string" ? [keys] : keys) {
      this.deleted.push(key);
      this.objects.delete(key);
    }
  }

  async list(options?: {
    readonly prefix?: string;
    readonly cursor?: string;
    readonly limit?: number;
    readonly include?: readonly ("httpMetadata" | "customMetadata")[];
  }): Promise<R2ListResultLike> {
    const all = [...this.objects.values()]
      .filter(({ key }) => key.startsWith(options?.prefix ?? ""))
      .sort((left, right) => left.key.localeCompare(right.key));
    const start = options?.cursor === undefined ? 0 : Number(options.cursor);
    const end = Math.min(start + (options?.limit ?? 1_000), all.length);
    return {
      objects: all.slice(start, end),
      truncated: end < all.length,
      ...(end < all.length ? { cursor: String(end) } : {}),
    };
  }

  createMultipartUpload(): Promise<R2MultipartUploadLike> {
    throw new Error("not used");
  }

  add(key: string, uploaded = OLD): void {
    this.objects.set(key, {
      key,
      size: 1,
      uploaded,
    });
  }
}

function space(id: string) {
  return createSpaceContext({
    spaceId: id,
    principalId: `principal-${id}`,
    authority: "admin",
    capabilities: ["backup:read", "backup:write"],
  });
}

async function backupRoot(id: string): Promise<string> {
  const bytes = new TextEncoder().encode(`space\0${id}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `spaces/${hash}/objects/memory-cortex/backups/`;
}

describe("R2BackupRepair", () => {
  it("deletes only stale, visible backup artifacts in the ambient space", async () => {
    const bucket = new RepairBucket();
    const selected = space("space-selected");
    const other = space("space-other");
    const root = await backupRoot(selected.spaceId);
    const otherRoot = await backupRoot(other.spaceId);
    const complete = `${root}v1/complete`;
    const staleReservation = `${root}v1/stale.__mc_reservation`;
    const orphanBodyWithReservation = `${root}v1/body-with-reservation`;
    const orphanMetadata = `${root}v1/metadata-only.__mc_meta`;
    const orphanBody = `${root}v1/body-only`;
    const recentOrphan = `${root}v1/recent-body`;
    bucket.add(complete);
    bucket.add(`${complete}.__mc_meta`);
    bucket.add(staleReservation);
    bucket.add(orphanBodyWithReservation);
    bucket.add(`${orphanBodyWithReservation}.__mc_reservation`);
    bucket.add(orphanMetadata);
    bucket.add(orphanBody);
    bucket.add(recentOrphan, RECENT);
    bucket.add(`${otherRoot}v1/body-only`);

    const repair = new R2BackupRepair(bucket, new FixedClock());
    const result = await repair.run(selected, {
      olderThan: new Date(NOW - 60_000),
      dryRun: false,
    });

    expect(result).toMatchObject({
      staleReservations: 2,
      orphanBodies: 2,
      orphanMetadata: 1,
      deleted: 5,
      dryRun: false,
      multipartLifecycleRequired: true,
    });
    expect(bucket.objects.has(complete)).toBe(true);
    expect(bucket.objects.has(`${complete}.__mc_meta`)).toBe(true);
    expect(bucket.objects.has(recentOrphan)).toBe(true);
    expect(bucket.objects.has(`${otherRoot}v1/body-only`)).toBe(true);
    expect(bucket.objects.has(staleReservation)).toBe(false);
    expect(bucket.objects.has(orphanBodyWithReservation)).toBe(false);
    expect(bucket.objects.has(orphanMetadata)).toBe(false);
    expect(bucket.objects.has(orphanBody)).toBe(false);
  });

  it("defaults to dry-run, is bounded, and rejects a future cutoff", async () => {
    const bucket = new RepairBucket();
    const selected = space("space-selected");
    const root = await backupRoot(selected.spaceId);
    bucket.add(`${root}v1/a`);
    bucket.add(`${root}v1/b`);
    const repair = new R2BackupRepair(bucket, new FixedClock());

    const result = await repair.run(selected, {
      olderThan: new Date(NOW - 60_000),
      limit: 1,
    });
    expect(result).toMatchObject({
      inspected: 1,
      orphanBodies: 1,
      deleted: 0,
      truncated: true,
      dryRun: true,
    });
    expect(bucket.objects.size).toBe(2);
    await expect(
      repair.run(selected, { olderThan: new Date(NOW + 1) }),
    ).rejects.toThrow(/earlier/);
  });
});
