import type {
  ConnectorHasher,
  ConnectorJsonObject,
  ConnectorJsonValue,
  SourceDoc,
  SourceEvent,
} from "@memory-cortex/connector-sdk";

import type { NormalizedSlackSettings } from "./config.js";
import { slackError } from "./errors.js";

export type SlackSnapshotEntry = ConnectorJsonObject & {
  readonly externalId: string;
  readonly revision: string;
};

export interface NormalizedSlackItem {
  readonly event: SourceEvent;
  readonly observedAt: string;
  readonly snapshot?: SlackSnapshotEntry;
  readonly tombstoneExternalId?: string;
  readonly threadRootTs?: string;
}

const SLACK_TIMESTAMP = /^(0|[1-9][0-9]{0,15})\.[0-9]{6}$/u;
const SLACK_ID = /^[A-Z][A-Z0-9]{1,31}$/u;

export async function normalizeSlackChannel(
  value: unknown,
  expectedChannelId: string,
  config: NormalizedSlackSettings,
  hasher: ConnectorHasher,
): Promise<NormalizedSlackItem> {
  if (!isRecord(value) || value["id"] !== expectedChannelId) {
    throw slackError("response-invalid", false);
  }
  const timestamp = channelTimestamp(value);
  const name = optionalText(value["name"], 512);
  const topic = nestedText(value["topic"], "value", config.maxBodyChars);
  const purpose = nestedText(value["purpose"], "value", config.maxBodyChars);
  const body = [
    name === undefined ? undefined : `Conversation: ${name}`,
    topic === undefined || topic.length === 0 ? undefined : `Topic: ${topic}`,
    purpose === undefined || purpose.length === 0
      ? undefined
      : `Purpose: ${purpose}`,
  ]
    .filter((part): part is string => part !== undefined)
    .join("\n");
  requireBodyBound(body, config.maxBodyChars);
  const author = optionalId(value["creator"]);
  const metadata: Record<string, ConnectorJsonValue> = {
    provider: "slack",
    workspaceId: config.workspaceId,
    channelId: expectedChannelId,
    conversationType: conversationType(value),
    isArchived: optionalBoolean(value["is_archived"]) ?? false,
    isPrivate: optionalBoolean(value["is_private"]) ?? false,
    isShared: optionalBoolean(value["is_shared"]) ?? false,
    isMember: optionalBoolean(value["is_member"]) ?? false,
    ...(optionalId(value["user"]) === undefined
      ? {}
      : { peerUserId: value["user"] as string }),
  };
  const externalId = channelExternalId(expectedChannelId);
  const document: SourceDoc = {
    external_id: externalId,
    source: config.source,
    timestamp,
    ...(author === undefined ? {} : { author }),
    ...(name === undefined ? {} : { subject: `#${name}` }),
    body,
    metadata,
  };
  const revision = `sha256:${await hasher.digestJson(
    {
      domain: "memory-cortex:slack:channel-revision:v1",
      document: document as unknown as ConnectorJsonValue,
    },
    "sha-256",
  )}`;
  const event: SourceEvent = { type: "upsert", document, revision };
  return Object.freeze({
    event,
    observedAt: timestamp,
    snapshot: Object.freeze({ externalId, revision }),
  });
}

export async function normalizeSlackMessage(
  value: unknown,
  channelId: string,
  config: NormalizedSlackSettings,
  hasher: ConnectorHasher,
): Promise<NormalizedSlackItem> {
  if (!isRecord(value) || value["type"] !== "message") {
    throw slackError("response-invalid", false);
  }
  if (value["subtype"] === "message_deleted") {
    const deletedTs = requireSlackTimestamp(value["deleted_ts"]);
    const observedAt = slackTimestampToIso(
      value["event_ts"] === undefined ? deletedTs : value["event_ts"],
    );
    const externalId = messageExternalId(channelId, deletedTs);
    const digest = await hasher.digestJson(
      {
        domain: "memory-cortex:slack:message-deleted:v1",
        workspaceId: config.workspaceId,
        channelId,
        deletedTs,
        eventTs:
          value["event_ts"] === undefined
            ? deletedTs
            : requireSlackTimestamp(value["event_ts"]),
      },
      "sha-256",
    );
    const event: SourceEvent = {
      type: "delete",
      external_id: externalId,
      revision: `deleted:${digest}`,
    };
    return Object.freeze({
      event,
      observedAt,
      tombstoneExternalId: externalId,
    });
  }
  if (value["hidden"] === true) {
    throw slackError("response-invalid", false);
  }

  const ts = requireSlackTimestamp(value["ts"]);
  const timestamp = slackTimestampToIso(ts);
  const threadTs =
    value["thread_ts"] === undefined
      ? ts
      : requireSlackTimestamp(value["thread_ts"]);
  const text = value["text"] === undefined ? "" : requireText(value["text"]);
  requireBodyBound(text, config.maxBodyChars);
  const subtype = optionalText(value["subtype"], 128);
  const editedTs = editedTimestamp(value["edited"]);
  const author =
    optionalId(value["user"]) ??
    optionalId(value["bot_id"]) ??
    optionalText(value["username"], 256);
  const replyCount = optionalInteger(value["reply_count"], 0, 1_000_000) ?? 0;
  const latestReply =
    value["latest_reply"] === undefined
      ? undefined
      : requireSlackTimestamp(value["latest_reply"]);
  const externalId = messageExternalId(channelId, ts);
  const metadata: Record<string, ConnectorJsonValue> = {
    provider: "slack",
    workspaceId: config.workspaceId,
    channelId,
    messageTs: ts,
    threadTs,
    isThreadRoot: threadTs === ts,
    isThreadReply: threadTs !== ts,
    replyCount,
    ...(latestReply === undefined ? {} : { latestReply }),
    ...(subtype === undefined ? {} : { subtype }),
    ...(optionalId(value["bot_id"]) === undefined
      ? {}
      : { botId: value["bot_id"] as string }),
  };
  const document: SourceDoc = {
    external_id: externalId,
    source: config.source,
    timestamp,
    ...(author === undefined ? {} : { author }),
    subject: threadTs === ts ? "Slack message" : "Slack thread reply",
    body: text,
    metadata,
  };
  const revision = `sha256:${await hasher.digestJson(
    {
      domain: "memory-cortex:slack:message-revision:v1",
      document: document as unknown as ConnectorJsonValue,
      editedTs: editedTs ?? null,
    },
    "sha-256",
  )}`;
  const event: SourceEvent = { type: "upsert", document, revision };
  return Object.freeze({
    event,
    observedAt:
      editedTs === undefined ? timestamp : slackTimestampToIso(editedTs),
    snapshot: Object.freeze({ externalId, revision }),
    ...(replyCount > 0 && threadTs === ts ? { threadRootTs: ts } : {}),
  });
}

export function channelExternalId(channelId: string): string {
  return `slack:channel:${channelId}`;
}

export function messageExternalId(channelId: string, ts: string): string {
  return `slack:message:${channelId}:${ts}`;
}

export function isSlackTimestamp(value: unknown): value is string {
  return typeof value === "string" && SLACK_TIMESTAMP.test(value);
}

export function slackTimestampToIso(value: unknown): string {
  const timestamp = requireSlackTimestamp(value);
  const [secondsText, fraction] = timestamp.split(".");
  const seconds = Number(secondsText);
  const milliseconds = Number(fraction?.slice(0, 3));
  const epochMilliseconds = seconds * 1_000 + milliseconds;
  if (!Number.isSafeInteger(epochMilliseconds)) {
    throw slackError("response-invalid", false);
  }
  const date = new Date(epochMilliseconds);
  if (!Number.isFinite(date.getTime())) {
    throw slackError("response-invalid", false);
  }
  return date.toISOString();
}

function channelTimestamp(value: Readonly<Record<string, unknown>>): string {
  const updated = value["updated"];
  if (Number.isSafeInteger(updated) && Number(updated) >= 0) {
    const date = new Date(Number(updated));
    if (Number.isFinite(date.getTime())) return date.toISOString();
  }
  const created = value["created"];
  if (Number.isSafeInteger(created) && Number(created) >= 0) {
    const milliseconds = Number(created) * 1_000;
    if (Number.isSafeInteger(milliseconds)) {
      const date = new Date(milliseconds);
      if (Number.isFinite(date.getTime())) return date.toISOString();
    }
  }
  throw slackError("response-invalid", false);
}

function conversationType(value: Readonly<Record<string, unknown>>): string {
  if (value["is_im"] === true) return "im";
  if (value["is_mpim"] === true) return "mpim";
  if (value["is_private"] === true || value["is_group"] === true) {
    return "private-channel";
  }
  return "public-channel";
}

function editedTimestamp(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw slackError("response-invalid", false);
  return requireSlackTimestamp(value["ts"]);
}

function nestedText(
  value: unknown,
  key: string,
  maximum: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw slackError("response-invalid", false);
  return optionalText(value[key], maximum);
}

function requireSlackTimestamp(value: unknown): string {
  if (!isSlackTimestamp(value)) throw slackError("response-invalid", false);
  return value;
}

function requireText(value: unknown): string {
  if (typeof value !== "string") throw slackError("response-invalid", false);
  return value;
}

function optionalText(value: unknown, maximum: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw slackError("response-invalid", false);
  if (value.length > maximum) throw slackError("response-too-large", false);
  return value;
}

function optionalId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === "") return undefined;
  if (typeof value !== "string" || !SLACK_ID.test(value)) {
    throw slackError("response-invalid", false);
  }
  return value;
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw slackError("response-invalid", false);
  return value;
}

function optionalInteger(
  value: unknown,
  minimum: number,
  maximum: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (
    !Number.isSafeInteger(value) ||
    Number(value) < minimum ||
    Number(value) > maximum
  ) {
    throw slackError("response-invalid", false);
  }
  return Number(value);
}

function requireBodyBound(value: string, maximum: number): void {
  if (value.length > maximum) throw slackError("response-too-large", false);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
