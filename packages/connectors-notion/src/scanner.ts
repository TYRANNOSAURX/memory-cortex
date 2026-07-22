import type {
  ConnectorCancellationSignal,
  ConnectorHasher,
  ConnectorJsonValue,
} from "@memory-cortex/connector-sdk";

import { assertNotionActive } from "./cancellation.js";
import { NotionApiClient } from "./client.js";
import type { NormalizedNotionConfig } from "./config.js";
import { notionError } from "./errors.js";
import { compareNotionStrings } from "./ordering.js";
import {
  blockHasChildren,
  blockId,
  blockInTrash,
  blockLine,
  blockRevisionState,
  blockType,
  discoveredFromBlock,
  normalizeNotionDatabase,
  normalizeNotionDataSource,
  normalizeNotionPage,
  notionObjectId,
  notionObjectIsInTrash,
  notionResourceKey,
  type NotionBlockSnapshot,
  type NotionDiscoveredResource,
  type ScannedNotionResource,
} from "./normalize.js";

export async function scanNotionScope(
  client: NotionApiClient,
  config: NormalizedNotionConfig,
  hasher: ConnectorHasher,
  cancellation: ConnectorCancellationSignal,
  knownResources: readonly NotionDiscoveredResource[] = [],
): Promise<readonly ScannedNotionResource[]> {
  const queue: NotionDiscoveredResource[] = [];
  const queued = new Set<string>();
  const visited = new Set<string>();
  const scanned: ScannedNotionResource[] = [];
  let scanCharacters = 0;

  const recordResource = (resource: ScannedNotionResource): void => {
    let serialized: string;
    try {
      serialized = JSON.stringify(resource.event);
    } catch {
      throw notionError("response-invalid", false);
    }
    scanCharacters +=
      serialized.length +
      resource.key.length +
      resource.stateToken.length +
      resource.observedAt.length;
    if (scanCharacters > config.maxScanCharacters) {
      throw notionError("response-too-large", false);
    }
    scanned.push(resource);
  };

  const enqueue = (resource: NotionDiscoveredResource): void => {
    const key = notionResourceKey(resource.kind, resource.id);
    if (queued.has(key)) return;
    queued.add(key);
    if (queued.size > config.maxResourcesPerPoll) {
      throw notionError("response-too-large", false);
    }
    queue.push(Object.freeze({ kind: resource.kind, id: resource.id }));
  };

  for (const root of config.roots) enqueue(root);
  // Previously committed resources are probed directly even if a fresh parent
  // listing omits them. This is how a row/page that left a query because it was
  // trashed can still return its authoritative in_trash tombstone. A resulting
  // 404 remains permission ambiguity and fails the poll without deletion.
  for (const resource of knownResources) enqueue(resource);

  while (queue.length > 0) {
    assertNotionActive(cancellation);
    queue.sort(compareDiscovered);
    const current = queue.shift();
    if (current === undefined) break;
    const key = notionResourceKey(current.kind, current.id);
    if (visited.has(key)) continue;
    visited.add(key);

    if (current.kind === "page") {
      const value = await client.retrievePage(current.id);
      assertExpectedObject(value, current);
      const blocks = notionObjectIsInTrash(value, "page")
        ? emptyBlockSnapshot()
        : await scanPageBlocks(client, current.id, config, cancellation);
      const resource = await normalizeNotionPage(value, blocks, config, hasher);
      recordResource(resource);
      for (const child of [...blocks.discovered].sort(compareDiscovered)) {
        enqueue(child);
      }
      continue;
    }

    if (current.kind === "database") {
      const value = await client.retrieveDatabase(current.id);
      assertExpectedObject(value, current);
      const normalized = await normalizeNotionDatabase(value, config, hasher);
      recordResource(normalized.resource);
      for (const child of [...normalized.dataSources].sort(compareDiscovered)) {
        enqueue(child);
      }
      continue;
    }

    const value = await client.retrieveDataSource(current.id);
    assertExpectedObject(value, current);
    const resource = await normalizeNotionDataSource(value, config, hasher);
    recordResource(resource);
    if (!notionObjectIsInTrash(value, "data_source")) {
      const pageIds = [...(await client.queryDataSource(current.id))].sort();
      if (new Set(pageIds).size !== pageIds.length) {
        throw notionError("response-invalid", false);
      }
      for (const id of pageIds) enqueue({ kind: "page", id });
    }
  }

  scanned.sort((left, right) => compareNotionStrings(left.key, right.key));
  if (new Set(scanned.map(({ key }) => key)).size !== scanned.length) {
    throw notionError("response-invalid", false);
  }
  return scanned;
}

async function scanPageBlocks(
  client: NotionApiClient,
  pageId: string,
  config: NormalizedNotionConfig,
  cancellation: ConnectorCancellationSignal,
): Promise<NotionBlockSnapshot> {
  const state: BlockScanState = {
    count: 0,
    seen: new Set<string>(),
    lines: [],
    revisionState: [],
    discovered: [],
  };
  await scanChildren(client, pageId, pageId, 0, config, cancellation, state);
  state.discovered.sort(compareDiscovered);
  return Object.freeze({
    text: state.lines.join("\n").trim(),
    revisionState: Object.freeze(state.revisionState),
    discovered: Object.freeze(state.discovered),
  });
}

interface BlockScanState {
  count: number;
  readonly seen: Set<string>;
  readonly lines: string[];
  readonly revisionState: ConnectorJsonValue[];
  readonly discovered: NotionDiscoveredResource[];
}

async function scanChildren(
  client: NotionApiClient,
  parentBlockId: string,
  pageId: string,
  depth: number,
  config: NormalizedNotionConfig,
  cancellation: ConnectorCancellationSignal,
  state: BlockScanState,
): Promise<void> {
  assertNotionActive(cancellation);
  if (depth >= config.maxBlockDepth) {
    throw notionError("response-too-large", false);
  }
  for await (const child of client.iterateBlockChildren(parentBlockId)) {
    assertNotionActive(cancellation);
    const id = blockId(child);
    if (state.seen.has(id)) throw notionError("response-invalid", false);
    state.seen.add(id);
    state.count += 1;
    if (state.count > config.maxBlocksPerPage) {
      throw notionError("response-too-large", false);
    }
    const type = blockType(child);
    const inTrash = blockInTrash(child);
    state.revisionState.push({
      pageId,
      parentBlockId,
      depth,
      state: blockRevisionState(child),
    });
    const discovered = discoveredFromBlock(child);
    if (discovered !== null) state.discovered.push(discovered);
    if (!inTrash) {
      const line = blockLine(child);
      if (line.length > 0) state.lines.push(`${"  ".repeat(depth)}${line}`);
    }
    if (
      !inTrash &&
      blockHasChildren(child) &&
      type !== "child_page" &&
      type !== "child_database"
    ) {
      await scanChildren(
        client,
        id,
        pageId,
        depth + 1,
        config,
        cancellation,
        state,
      );
    }
  }
}

function assertExpectedObject(
  value: unknown,
  expected: NotionDiscoveredResource,
): void {
  if (notionObjectId(value, expected.kind) !== expected.id) {
    throw notionError("response-invalid", false);
  }
}

function emptyBlockSnapshot(): NotionBlockSnapshot {
  return Object.freeze({
    text: "",
    revisionState: Object.freeze([]),
    discovered: Object.freeze([]),
  });
}

function compareDiscovered(
  left: NotionDiscoveredResource,
  right: NotionDiscoveredResource,
): number {
  return compareNotionStrings(
    notionResourceKey(left.kind, left.id),
    notionResourceKey(right.kind, right.id),
  );
}
