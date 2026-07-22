import {
  assertSpaceContext,
  type Clock,
  type SpaceContext,
} from "@memory-cortex/contracts";

import type { R2BucketLike, R2ObjectLike } from "./cloudflare-types.js";
import { sha256Hex } from "./util.js";

const BACKUP_LOGICAL_PREFIX = "memory-cortex/backups/";
const METADATA_SUFFIX = ".__mc_meta";
const RESERVATION_SUFFIX = ".__mc_reservation";
const DEFAULT_LIMIT = 1_000;

export interface R2BackupRepairOptions {
  /** Objects newer than this instant are always left alone. */
  readonly olderThan: Date;
  /** Reports candidates without deleting them. Defaults to true. */
  readonly dryRun?: boolean;
  /** Maximum physical objects inspected in one bounded pass. */
  readonly limit?: number;
}

export interface R2BackupRepairResult {
  readonly inspected: number;
  readonly staleReservations: number;
  readonly orphanBodies: number;
  readonly orphanMetadata: number;
  readonly deleted: number;
  readonly truncated: boolean;
  readonly dryRun: boolean;
  /** Incomplete multipart uploads need a bucket lifecycle rule; bindings cannot enumerate them. */
  readonly multipartLifecycleRequired: true;
}

/**
 * Repairs visible artifacts left by interrupted backup writers. It is
 * intentionally fenced to the authenticated space's backup prefix and never
 * enumerates another space. Incomplete multipart uploads are not visible to
 * the Worker binding and must be covered by a provisioned R2 lifecycle rule.
 */
export class R2BackupRepair {
  constructor(
    private readonly bucket: R2BucketLike,
    private readonly clock: Clock,
  ) {}

  async run(
    space: SpaceContext,
    options: R2BackupRepairOptions,
  ): Promise<R2BackupRepairResult> {
    assertSpaceContext(space);
    if (!Number.isFinite(options.olderThan.getTime())) {
      throw new TypeError("olderThan must be a valid Date");
    }
    if (options.olderThan.getTime() >= this.clock.now().getTime()) {
      throw new TypeError("olderThan must be earlier than the current time");
    }
    const limit = options.limit ?? DEFAULT_LIMIT;
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 10_000) {
      throw new TypeError(
        "limit must be a positive integer no greater than 10000",
      );
    }
    const dryRun = options.dryRun ?? true;
    const root = await physicalBackupRoot(space.spaceId);
    const cutoff = options.olderThan.getTime();
    let inspected = 0;
    let staleReservations = 0;
    let orphanBodies = 0;
    let orphanMetadata = 0;
    let deleted = 0;
    let cursor: string | undefined;
    let truncated = false;

    for (;;) {
      const remaining = limit - inspected;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const page = await this.bucket.list({
        prefix: root,
        ...(cursor === undefined ? {} : { cursor }),
        limit: Math.min(remaining, 1_000),
        include: ["customMetadata"],
      });
      for (const object of page.objects) {
        if (inspected >= limit) {
          truncated = true;
          break;
        }
        inspected += 1;
        if (object.uploaded.getTime() > cutoff) continue;

        if (object.key.endsWith(RESERVATION_SUFFIX)) {
          const bodyKey = object.key.slice(0, -RESERVATION_SUFFIX.length);
          const [body, metadata] = await Promise.all([
            this.bucket.head(bodyKey),
            this.bucket.head(`${bodyKey}${METADATA_SUFFIX}`),
          ]);
          if (
            !olderOrMissing(body, cutoff) ||
            !olderOrMissing(metadata, cutoff)
          ) {
            continue;
          }
          staleReservations += 1;
          const keys = [object.key];
          if (body !== null && metadata === null) {
            orphanBodies += 1;
            keys.push(body.key);
          }
          if (metadata !== null && body === null) {
            orphanMetadata += 1;
            keys.push(metadata.key);
          }
          if (!dryRun) {
            await this.bucket.delete(keys);
            deleted += keys.length;
          }
          continue;
        }

        if (object.key.endsWith(METADATA_SUFFIX)) {
          const bodyKey = object.key.slice(0, -METADATA_SUFFIX.length);
          const [body, reservation] = await Promise.all([
            this.bucket.head(bodyKey),
            this.bucket.head(`${bodyKey}${RESERVATION_SUFFIX}`),
          ]);
          if (body === null && reservation === null) {
            orphanMetadata += 1;
            if (!dryRun && (await stillOld(this.bucket, object.key, cutoff))) {
              await this.bucket.delete(object.key);
              deleted += 1;
            }
          }
          continue;
        }

        const [metadata, reservation] = await Promise.all([
          this.bucket.head(`${object.key}${METADATA_SUFFIX}`),
          this.bucket.head(`${object.key}${RESERVATION_SUFFIX}`),
        ]);
        if (metadata === null && reservation === null) {
          orphanBodies += 1;
          if (!dryRun && (await stillOld(this.bucket, object.key, cutoff))) {
            await this.bucket.delete(object.key);
            deleted += 1;
          }
        }
      }
      if (truncated || !page.truncated) break;
      if (!page.cursor) {
        throw new Error("R2 returned a truncated repair page without a cursor");
      }
      cursor = page.cursor;
    }

    return Object.freeze({
      inspected,
      staleReservations,
      orphanBodies,
      orphanMetadata,
      deleted,
      truncated,
      dryRun,
      multipartLifecycleRequired: true,
    });
  }
}

async function physicalBackupRoot(spaceId: string): Promise<string> {
  const digest = await sha256Hex(`space\0${spaceId}`);
  return `spaces/${digest}/objects/${BACKUP_LOGICAL_PREFIX}`;
}

function olderOrMissing(object: R2ObjectLike | null, cutoff: number): boolean {
  return object === null || object.uploaded.getTime() <= cutoff;
}

async function stillOld(
  bucket: R2BucketLike,
  key: string,
  cutoff: number,
): Promise<boolean> {
  const current = await bucket.head(key);
  return current !== null && current.uploaded.getTime() <= cutoff;
}
