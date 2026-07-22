import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { TextEncoder } from "node:util";

import {
  SourceConnectorError,
  createConnectorInstance,
} from "@memory-cortex/connector-sdk";
import {
  MockConnectorHost,
  MockConnectorHostError,
  runConnectorConformance,
} from "@memory-cortex/connector-sdk/testing";

import {
  createRssConnectorDefinition,
  manifest,
  parseFeedXml,
} from "../dist/index.js";

const encoder = new TextEncoder();
const NEVER_CANCELLED = Object.freeze({
  cancelled: false,
  wait: () => new Promise(() => undefined),
});

test("parses bounded RSS 2.0 and Atom 1.0 documents", () => {
  const rss = parseFeedXml(rssFeed([rssItem("alpha", "Alpha", "first")]), 10);
  assert.equal(rss.format, "rss2");
  assert.equal(rss.entries[0]?.identity, "alpha");
  assert.equal(rss.entries[0]?.body, "first");

  const atom = parseFeedXml(
    atomFeed([atomEntry("urn:test:beta", "Beta", "second")]),
    10,
  );
  assert.equal(atom.format, "atom");
  assert.equal(atom.entries[0]?.identity, "urn:test:beta");
  assert.equal(atom.entries[0]?.body, "second");

  const xhtml = parseFeedXml(
    atomFeed([
      '<entry><id>urn:test:mixed</id><title>Mixed</title><updated>2030-01-02T03:04:05Z</updated><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>before <b>middle</b> after</p></div></content></entry>',
    ]),
    10,
  );
  assert.equal(xhtml.entries[0]?.body, "before middle after");
});

test("rejects DTDs and configured item overflows", () => {
  assert.throws(
    () => parseFeedXml('<!DOCTYPE rss [<!ENTITY x "boom">]><rss/>', 10),
    sourceFailure("response-invalid", false),
  );
  assert.throws(
    () =>
      parseFeedXml(
        rssFeed([rssItem("a", "A", "a"), rssItem("b", "B", "b")]),
        1,
      ),
    sourceFailure("response-too-large", false),
  );
});

test("uses stable identities, HTTP validators, and crash-safe replay", async () => {
  const xml = rssFeed([rssItem("alpha", "Alpha", "first")]);
  const transport = new StatefulTransport(() =>
    response(200, xml, { etag: '"v1"' }),
  );
  const first = createInstance(transport, "replay-installation");
  const host = new MockConnectorHost(first);

  await assert.rejects(
    host.run({ crashAfterApplyAtSequence: 0 }),
    (error) =>
      error instanceof MockConnectorHostError &&
      error.code === "injected-crash",
  );
  assert.equal(host.documents().length, 1);

  const restarted = host.restart(
    createInstance(transport, "replay-installation"),
  );
  const replay = await restarted.run();
  assert.equal(replay.pagesApplied, 0);
  assert.equal(replay.checkpoint?.cursor.sequence, 0);
  assert.equal(restarted.documents()[0]?.subject, "Alpha");

  transport.handler = ({ headers }) => {
    assert.equal(headers["if-none-match"], '"v1"');
    return response(304, "");
  };
  const unchanged = await restarted.run();
  assert.equal(unchanged.pagesObserved, 0);
});

test("follows bounded Atom next links before committing one SDK page", async () => {
  const transport = new StatefulTransport(({ url }) =>
    url.endsWith("/feed.xml")
      ? response(
          200,
          atomFeed(
            [atomEntry("urn:test:a", "A", "one")],
            '<link rel="next" href="/archive.xml"/>',
          ),
        )
      : response(200, atomFeed([atomEntry("urn:test:b", "B", "two")])),
  );
  const host = new MockConnectorHost(
    createInstance(transport, "pagination-installation"),
  );
  const result = await host.run();

  assert.equal(result.pagesApplied, 1);
  assert.equal(result.eventsObserved, 2);
  assert.equal(host.documents().length, 2);
  assert.deepEqual(transport.urls, [
    "https://feeds.example.test/feed.xml",
    "https://feeds.example.test/archive.xml",
  ]);
});

test("does not infer deletion when an entry disappears from a rolling feed", async () => {
  let items = [
    rssItem("alpha", "Alpha", "one"),
    rssItem("beta", "Beta", "two"),
  ];
  const transport = new StatefulTransport(() => response(200, rssFeed(items)));
  const host = new MockConnectorHost(
    createInstance(transport, "rolling-installation"),
  );
  await host.run();
  assert.equal(host.documents().length, 2);

  items = [rssItem("beta", "Beta", "two")];
  await host.run();
  assert.deepEqual(
    host
      .documents()
      .map(({ subject }) => subject)
      .sort(),
    ["Beta", "Alpha"].sort(),
  );
  assert.equal(manifest.capabilities.includes("deletes"), false);
});

test("retries throttling with a bounded Retry-After and reports exhaustion", async () => {
  let attempts = 0;
  const sleeps = [];
  const context = createContext(sleeps);
  const transport = new StatefulTransport(() => {
    attempts += 1;
    return attempts === 1
      ? response(429, "", { "retry-after": "2" })
      : response(200, rssFeed([rssItem("ok", "OK", "done")]));
  });
  const host = new MockConnectorHost(
    createInstance(
      transport,
      "retry-installation",
      { maxAttempts: 2 },
      context,
    ),
  );
  await host.run();
  assert.deepEqual(sleeps, [2_000]);

  const exhausted = createInstance(
    new StatefulTransport(() => response(429, "", { "retry-after": "999999" })),
    "throttled-installation",
    { maxAttempts: 1, maxRetryAfterMs: 5_000 },
  );
  await assert.rejects(
    firstPoll(exhausted),
    sourceFailure("throttled", true, 5_000),
  );
});

test("maps authentication, permission, oversized, and hostile-link failures", async () => {
  for (const [status, code] of [
    [401, "authentication-failed"],
    [403, "permission-denied"],
  ]) {
    const connector = createInstance(
      new StatefulTransport(() => response(status, "")),
      `${code}-installation`,
      { maxAttempts: 1 },
    );
    await assert.rejects(firstPoll(connector), sourceFailure(code, false));
  }

  const oversized = createInstance(
    new StatefulTransport(() => ({
      status: 200,
      headers: {},
      body: new Uint8Array(2_000),
    })),
    "oversized-installation",
    { maxResponseBytes: 1_024 },
  );
  await assert.rejects(
    firstPoll(oversized),
    sourceFailure("response-too-large", false),
  );

  const hostile = createInstance(
    new StatefulTransport(() =>
      response(
        200,
        atomFeed(
          [atomEntry("urn:test:a", "A", "one")],
          '<link rel="next" href="http://127.0.0.1/private"/>',
        ),
      ),
    ),
    "hostile-installation",
  );
  await assert.rejects(
    firstPoll(hostile),
    sourceFailure("hostile-link", false),
  );
});

test("aborts an in-flight request when cancellation is requested", async () => {
  const cancellation = mutableCancellation();
  let observedAbort = false;
  const transport = new StatefulTransport(
    ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            observedAbort = true;
            reject(new Error("synthetic abort"));
          },
          { once: true },
        );
      }),
  );
  const connector = createInstance(transport, "cancel-installation");
  const pending = firstPoll(connector, cancellation.signal);
  cancellation.cancel();
  await assert.rejects(pending, sourceFailure("cancelled", false));
  assert.equal(observedAbort, true);
});

test("passes the public conformance runner with source failure scenarios", async () => {
  const report = await runConnectorConformance({
    createSubject: () => {
      let visible = 1;
      const transport = new StatefulTransport(() =>
        response(
          200,
          rssFeed(
            [
              rssItem("alpha", "Alpha", "one"),
              rssItem("beta", "Beta", "two"),
            ].slice(0, visible),
          ),
        ),
      );
      return {
        connector: createInstance(transport, "conformance-installation"),
        crashAfterApplyAtSequence: 0,
        advanceIncremental() {
          visible = 2;
        },
      };
    },
    source: {
      authenticationFailed: {
        create: () =>
          createInstance(
            new StatefulTransport(() => response(401, "")),
            "conformance-auth-failure",
            { maxAttempts: 1 },
          ),
        operation: "poll",
        retryable: false,
      },
      throttled: {
        create: () =>
          createInstance(
            new StatefulTransport(() =>
              response(429, "", { "retry-after": "2" }),
            ),
            "conformance-throttled",
            { maxAttempts: 1 },
          ),
        operation: "poll",
        retryable: true,
        retryAfterMs: 2_000,
      },
      cursorRecovery: {
        create: () =>
          createInstance(
            new StatefulTransport(() =>
              response(200, rssFeed([rssItem("alpha", "Alpha", "one")])),
            ),
            "conformance-cursor",
          ),
        cursor: {
          connectorId: "conformance-cursor",
          position: { version: 99 },
          sequence: 3,
        },
        code: "cursor-invalid",
      },
    },
  });

  assert.equal(report.status, "passed", JSON.stringify(report));
  assert.equal(
    report.checks.find(({ id }) => id === "deletes")?.status,
    "skipped",
  );
  assert.equal(
    report.checks.find(({ id }) => id === "source-throttling")?.status,
    "passed",
  );
});

class StatefulTransport {
  urls = [];

  constructor(handler) {
    this.handler = handler;
  }

  async request(input) {
    this.urls.push(input.url);
    return this.handler(input);
  }
}

function createInstance(
  transport,
  instanceId,
  overrides = {},
  context = createContext(),
) {
  return createConnectorInstance(createRssConnectorDefinition(transport), {
    instanceId,
    settings: {
      feedUrl: "https://feeds.example.test/feed.xml",
      maxAttempts: 1,
      ...overrides,
    },
    context,
  });
}

function createContext(sleeps = []) {
  return {
    clock: {
      now: () => new Date("2030-01-02T03:04:05.000Z"),
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
    },
    credentials: {
      withSecret: async (_name, operation) => {
        const value = new Uint8Array([1, 2, 3]);
        try {
          return await operation(value);
        } finally {
          value.fill(0);
        }
      },
    },
    hasher: {
      create: () => {
        const hash = createHash("sha256");
        return {
          update: (chunk) => hash.update(chunk),
          digest: async () => hash.digest("hex"),
        };
      },
      digestJson: async (value) =>
        createHash("sha256").update(canonical(value)).digest("hex"),
    },
  };
}

async function firstPoll(connector, cancellation = NEVER_CANCELLED) {
  const iterable = connector.poll(null, { cancellation });
  const iterator = iterable[Symbol.asyncIterator]();
  try {
    return await iterator.next();
  } finally {
    await iterator.return?.();
  }
}

function response(status, body, headers = {}) {
  return Object.freeze({
    status,
    headers: Object.freeze({ ...headers }),
    body: encoder.encode(body),
  });
}

function rssFeed(items) {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Fixture feed</title><lastBuildDate>Wed, 02 Jan 2030 03:04:05 GMT</lastBuildDate>${items.join("")}</channel></rss>`;
}

function rssItem(id, title, body) {
  return `<item><guid isPermaLink="false">${id}</guid><title>${title}</title><description><![CDATA[<p>${body}</p>]]></description><pubDate>Wed, 02 Jan 2030 03:04:05 GMT</pubDate></item>`;
}

function atomFeed(entries, extra = "") {
  return `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><id>urn:test:feed</id><title>Fixture feed</title><updated>2030-01-02T03:04:05Z</updated>${extra}${entries.join("")}</feed>`;
}

function atomEntry(id, title, body) {
  return `<entry><id>${id}</id><title>${title}</title><updated>2030-01-02T03:04:05Z</updated><content type="html">&lt;p&gt;${body}&lt;/p&gt;</content></entry>`;
}

function sourceFailure(code, retryable, retryAfterMs) {
  return (error) => {
    assert.equal(error instanceof SourceConnectorError, true);
    assert.equal(error.code, code);
    assert.equal(error.retryable, retryable);
    assert.equal(error.retryAfterMs, retryAfterMs);
    return true;
  };
}

function mutableCancellation() {
  let cancelled = false;
  let resolve;
  const waited = new Promise((done) => {
    resolve = done;
  });
  return {
    signal: {
      get cancelled() {
        return cancelled;
      },
      wait: () => waited,
    },
    cancel() {
      cancelled = true;
      resolve();
    },
  };
}

function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key] ?? null)}`)
    .join(",")}}`;
}
