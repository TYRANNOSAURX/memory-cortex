import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  NATIVE_APP_MAX_FACT_VALUE_BYTES,
  NATIVE_APP_MAX_HEALTH_COMPONENTS,
  NATIVE_APP_MAX_JSON_KEY_CODE_UNITS,
  NATIVE_APP_MAX_JSON_NODES,
  NATIVE_APP_MAX_JSON_STRING_CODE_UNITS,
  parseNativeAppEvent,
  parseNativeAppMethodParams,
  parseNativeAppMethodResult,
  parseNativeAppRequest,
  parseNativeAppResponse,
  isBoundedNativeJson,
  type NativeAppMethod,
} from "../src/index.js";

const fixtureRoot = join(import.meta.dirname, "fixtures", "protocol-v1");

const responseMethods: Readonly<Record<string, NativeAppMethod>> = {
  "activity-recent.response.json": "activity.recent",
  "hello.response.json": "hello",
  "hygiene-commit.response.json": "hygiene.commit",
  "hygiene-preview.response.json": "hygiene.preview",
  "hygiene-proposal.response.json": "hygiene.propose",
  "hygiene-scan.response.json": "hygiene.propose",
  "memory-correct.response.json": "memory.correct",
  "memory-detail.response.json": "memory.detail",
  "memory-list.response.json": "memory.list",
  "memory-promote.response.json": "memory.promote",
  "memory-retract.response.json": "memory.retract",
  "memory-search.response.json": "memory.search",
  "mutation.response.json": "memory.correct",
  "review-pending.response.json": "review.pending",
  "spaces-close.response.json": "spaces.close",
  "spaces-open.response.json": "spaces.open",
  "system-summary.response.json": "system.summary",
};

describe("native app protocol v1 golden fixtures", () => {
  it("strictly validates params for every method", async () => {
    const requests = (await fixture("requests.json")) as unknown[];
    expect(requests).toHaveLength(15);
    const methods = new Set<NativeAppMethod>();
    for (const value of requests) {
      const request = parseNativeAppRequest(value);
      parseNativeAppMethodParams(request.method, request.params);
      methods.add(request.method);
    }
    expect(methods.size).toBe(15);
  });

  it("strictly validates every successful response DTO", async () => {
    const names = await readdir(fixtureRoot);
    const successful = names.filter(
      (name) => responseMethods[name] !== undefined,
    );
    expect(successful.sort()).toEqual(Object.keys(responseMethods).sort());
    for (const name of successful) {
      const response = parseNativeAppResponse(await fixture(name));
      expect("result" in response).toBe(true);
      if (!("result" in response)) throw new Error("Expected fixture result");
      parseNativeAppMethodResult(responseMethods[name]!, response.result);
    }
  });

  it("strictly validates the shared error and event envelopes", async () => {
    const error = parseNativeAppResponse(await fixture("error.response.json"));
    expect("error" in error && error.error.code).toBe(
      "operation_not_supported",
    );
    expect(
      parseNativeAppEvent(await fixture("memory-changed.event.json")).event,
    ).toBe("memory.changed");
    expect(
      parseNativeAppEvent(await fixture("protocol-fatal.event.json")).event,
    ).toBe("protocol.fatal");
  });

  it("rejects unknown fields and method/result mismatches", async () => {
    const hello = (await fixture("hello.response.json")) as {
      readonly result: Record<string, unknown>;
    };
    expect(() =>
      parseNativeAppMethodResult("hello", {
        ...hello.result,
        unexpected: true,
      }),
    ).toThrow();
    const mutation = (await fixture("memory-correct.response.json")) as {
      readonly result: unknown;
    };
    expect(() =>
      parseNativeAppMethodResult("memory.promote", mutation.result),
    ).toThrow();
  });
});

describe("native app protocol v1 safety bounds", () => {
  it("accepts safe integers and rejects lossy or non-finite numbers", () => {
    const params = correctionParams({
      type: "number",
      value: Number.MAX_SAFE_INTEGER,
    });
    expect(() =>
      parseNativeAppMethodParams("memory.correct", params),
    ).not.toThrow();
    expect(() =>
      parseNativeAppRequest({
        id: "req-safe-number",
        version: 1,
        method: "memory.correct",
        params,
      }),
    ).not.toThrow();

    for (const value of [
      Number.MAX_SAFE_INTEGER + 1,
      Number.MIN_SAFE_INTEGER - 1,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NaN,
    ]) {
      expect(() =>
        parseNativeAppMethodParams(
          "memory.correct",
          correctionParams({ type: "number", value }),
        ),
      ).toThrow();
      expect(() =>
        parseNativeAppRequest({
          id: "req-unsafe-number",
          version: 1,
          method: "memory.correct",
          params: correctionParams({ type: "number", value }),
        }),
      ).toThrow();
    }

    const mutation = mutationResult(Number.MAX_SAFE_INTEGER);
    expect(() =>
      parseNativeAppMethodResult("memory.correct", mutation),
    ).not.toThrow();
    expect(() =>
      parseNativeAppMethodResult(
        "memory.correct",
        mutationResult(Number.MAX_SAFE_INTEGER + 1),
      ),
    ).toThrow();
  });

  it("applies the same integer contract to unsolicited events", () => {
    const event = {
      version: 1,
      event: "memory.changed",
      spaceSession: "A".repeat(32),
      payload: mutationResult(Number.MAX_SAFE_INTEGER),
    };
    expect(() => parseNativeAppEvent(event)).not.toThrow();
    expect(() =>
      parseNativeAppEvent({
        ...event,
        payload: mutationResult(Number.MAX_SAFE_INTEGER + 1),
      }),
    ).toThrow();
  });

  it("accepts RFC 3339 timestamps through nanoseconds only", () => {
    for (const occurredAt of [
      "2031-03-04T05:06:07Z",
      "2031-03-04T05:06:07.123456789+18:00",
      "2031-03-04T05:06:07.1-07:30",
    ]) {
      expect(() =>
        parseNativeAppMethodResult(
          "activity.recent",
          activityResult(occurredAt),
        ),
      ).not.toThrow();
    }

    for (const occurredAt of [
      "2031-03-04T05:06:07.1234567890Z",
      "2031-03-04T05:06:07+24:00",
      "2031-03-04T05:06:07+02:60",
      "2031-03-04T05:06:07+18:01",
      "2031-03-04T05:06:07-23:59",
      "2031-03-04T05:06:07+0230",
      "2031-03-04T05:06Z",
      "2031-02-29T05:06:07Z",
      "0000-01-01T00:00:00Z",
      "2".repeat(65),
    ]) {
      expect(() =>
        parseNativeAppMethodResult(
          "activity.recent",
          activityResult(occurredAt),
        ),
      ).toThrow();
    }
  });

  it("bounds recursive wire JSON by depth, nodes, and UTF-16 string units", () => {
    expect(isBoundedNativeJson(nestedArray(24))).toBe(true);
    expect(isBoundedNativeJson(nestedArray(25))).toBe(false);
    expect(
      isBoundedNativeJson(
        Array.from({ length: NATIVE_APP_MAX_JSON_NODES - 1 }, () => null),
      ),
    ).toBe(true);
    expect(
      isBoundedNativeJson(
        Array.from({ length: NATIVE_APP_MAX_JSON_NODES }, () => null),
      ),
    ).toBe(false);

    const maxEmojiString = "🧠".repeat(
      NATIVE_APP_MAX_JSON_STRING_CODE_UNITS / 2,
    );
    expect(isBoundedNativeJson(maxEmojiString)).toBe(true);
    expect(isBoundedNativeJson(`${maxEmojiString}🧠`)).toBe(false);
    expect(
      isBoundedNativeJson({
        ["k".repeat(NATIVE_APP_MAX_JSON_KEY_CODE_UNITS)]: null,
      }),
    ).toBe(true);
    expect(
      isBoundedNativeJson({
        ["k".repeat(NATIVE_APP_MAX_JSON_KEY_CODE_UNITS + 1)]: null,
      }),
    ).toBe(false);

    expect(() =>
      parseNativeAppMethodParams(
        "memory.correct",
        correctionParams({ type: "json", value: nestedArray(22) }),
      ),
    ).not.toThrow();
    expect(() =>
      parseNativeAppRequest({
        id: "req-depth-boundary",
        version: 1,
        method: "memory.correct",
        params: correctionParams({ type: "json", value: nestedArray(22) }),
      }),
    ).not.toThrow();
    expect(() =>
      parseNativeAppMethodParams(
        "memory.correct",
        correctionParams({ type: "json", value: nestedArray(23) }),
      ),
    ).toThrow();
    expect(() =>
      parseNativeAppRequest({
        id: "req-over-depth",
        version: 1,
        method: "memory.correct",
        params: correctionParams({ type: "json", value: nestedArray(23) }),
      }),
    ).toThrow();

    expect(() =>
      parseNativeAppResponse({
        id: "req-deep-response",
        version: 1,
        result: nestedArray(24),
      }),
    ).not.toThrow();
    expect(() =>
      parseNativeAppResponse({
        id: "req-over-deep-response",
        version: 1,
        result: nestedArray(25),
      }),
    ).toThrow();
  });

  it("enforces the exact node ceiling on method parameters", () => {
    expect(() =>
      parseNativeAppMethodParams(
        "memory.correct",
        correctionParams({
          type: "json",
          value: Array.from(
            { length: NATIVE_APP_MAX_JSON_NODES - 6 },
            () => null,
          ),
        }),
      ),
    ).not.toThrow();
    expect(() =>
      parseNativeAppMethodParams(
        "memory.correct",
        correctionParams({
          type: "json",
          value: Array.from(
            { length: NATIVE_APP_MAX_JSON_NODES - 5 },
            () => null,
          ),
        }),
      ),
    ).toThrow();
  });

  it("caps an encoded fact value at 128 KiB", () => {
    expect(() =>
      parseNativeAppMethodParams(
        "memory.correct",
        correctionParams({
          type: "string",
          value: "x".repeat(NATIVE_APP_MAX_FACT_VALUE_BYTES - 64),
        }),
      ),
    ).not.toThrow();
    expect(() =>
      parseNativeAppMethodParams(
        "memory.correct",
        correctionParams({
          type: "string",
          value: "x".repeat(NATIVE_APP_MAX_FACT_VALUE_BYTES),
        }),
      ),
    ).toThrow();
  });

  it("caps health components at the Swift rendering bound", async () => {
    const envelope = (await fixture("system-summary.response.json")) as {
      readonly result: Readonly<Record<string, unknown>>;
    };
    const health = envelope.result["health"] as Readonly<
      Record<string, unknown>
    >;
    const component = {
      name: "sqlite",
      status: "healthy",
      code: "sqlite-available",
    };
    const summaryWithComponents = (count: number) => ({
      ...envelope.result,
      health: {
        ...health,
        components: Array.from({ length: count }, () => component),
      },
    });

    expect(() =>
      parseNativeAppMethodResult(
        "system.summary",
        summaryWithComponents(NATIVE_APP_MAX_HEALTH_COMPONENTS),
      ),
    ).not.toThrow();
    expect(() =>
      parseNativeAppMethodResult(
        "system.summary",
        summaryWithComponents(NATIVE_APP_MAX_HEALTH_COMPONENTS + 1),
      ),
    ).toThrow();
  });
});

async function fixture(name: string): Promise<unknown> {
  return JSON.parse(await readFile(join(fixtureRoot, name), "utf8")) as unknown;
}

function correctionParams(value: unknown): Readonly<Record<string, unknown>> {
  return {
    factId: "fact:current",
    expectedRevision: "revision:9",
    value,
  };
}

function mutationResult(
  chainSequence: number,
): Readonly<Record<string, unknown>> {
  return {
    operation: "correct",
    status: "applied",
    previousFactId: "fact:current",
    currentFactId: "fact:corrected",
    headRevision: "revision:10",
    chainSequence,
  };
}

function activityResult(occurredAt: string): Readonly<Record<string, unknown>> {
  return {
    events: [
      {
        sequence: 1,
        kind: "memory.asserted",
        factId: "fact:current",
        entityId: "entity:one",
        path: "/people/one",
        attribute: "name",
        authority: "interactive",
        occurredAt,
      },
    ],
    windowStartSequence: 0,
    earlierEventsMayExist: false,
  };
}

function nestedArray(depth: number): unknown {
  let value: unknown = null;
  for (let index = 0; index < depth; index += 1) value = [value];
  return value;
}
