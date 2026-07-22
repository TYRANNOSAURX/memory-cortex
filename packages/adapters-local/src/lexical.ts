import {
  assertSpaceContext,
  type JsonValue,
  type LexicalDocument,
  type LexicalHit,
  type LexicalMutation,
  type LexicalQuery,
  type LexicalStore,
  type SpaceContext,
} from "@memory-cortex/contracts";

import {
  LocalDatabase,
  asRecord,
  canonicalJson,
  parseJson,
  requiredNumber,
  requiredString,
  type LocalPersistenceOptions,
} from "./database.js";

/** SQLite FTS5 lexical index, physically partitioned by ambient space. */
export class LocalLexicalStore implements LexicalStore {
  readonly #local: LocalDatabase;

  constructor(options: LocalPersistenceOptions) {
    this.#local = new LocalDatabase(options);
    this.#local.database.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS local_lexical_fts USING fts5(
        space_key UNINDEXED,
        document_id UNINDEXED,
        title,
        body,
        metadata_json UNINDEXED,
        generation UNINDEXED,
        tokenize = 'unicode61 remove_diacritics 2'
      );
    `);
  }

  async apply(space: SpaceContext, mutation: LexicalMutation): Promise<void> {
    assertSpaceContext(space);
    this.#local.transaction(() => {
      if (mutation.type === "delete") {
        const remove = this.#local.database.prepare(
          `DELETE FROM local_lexical_fts
           WHERE space_key = ? AND document_id = ?`,
        );
        for (const id of mutation.ids) remove.run(space.spaceId, id);
        return;
      }
      const remove = this.#local.database.prepare(
        `DELETE FROM local_lexical_fts
         WHERE space_key = ? AND document_id = ?`,
      );
      const insert = this.#local.database.prepare(
        `INSERT INTO local_lexical_fts(
           space_key, document_id, title, body, metadata_json, generation
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const document of mutation.documents) {
        remove.run(space.spaceId, document.id);
        insert.run(
          space.spaceId,
          document.id,
          document.title ?? "",
          document.body,
          JSON.stringify(document.metadata),
          document.generation,
        );
      }
    });
  }

  async search(
    space: SpaceContext,
    query: LexicalQuery,
  ): Promise<readonly LexicalHit[]> {
    assertSpaceContext(space);
    const terms = unique(tokenize(query.query));
    if (terms.length === 0) return [];
    const expression = terms.map(quoteFtsTerm).join(" OR ");
    const rows = this.#local.database
      .prepare(
        `SELECT document_id, title, body, metadata_json,
                bm25(local_lexical_fts, 0.0, 0.0, 10.0, 1.0, 0.0, 0.0)
                  AS relevance
         FROM local_lexical_fts
         WHERE local_lexical_fts MATCH ? AND space_key = ?
         ORDER BY relevance ASC, document_id ASC`,
      )
      .all(expression, space.spaceId);

    const matches = rows
      .map((raw) => {
        const row = asRecord(raw);
        const metadata = parseJson<Record<string, JsonValue>>(
          requiredString(row, "metadata_json"),
        );
        if (!metadataMatches(metadata, query.metadata)) return null;
        const title = requiredString(row, "title");
        const body = requiredString(row, "body");
        const actualTerms = new Set(tokenize(`${title} ${body}`));
        return {
          id: requiredString(row, "document_id"),
          score: -requiredNumber(row, "relevance"),
          matchedTerms: terms.filter((term) => actualTerms.has(term)),
          metadata: structuredClone(metadata),
        };
      })
      .filter((hit): hit is Omit<LexicalHit, "rank"> => hit !== null)
      .slice(0, query.limit);
    return matches.map((hit, index) => ({ ...hit, rank: index + 1 }));
  }

  async rebuild(
    space: SpaceContext,
    rows: AsyncIterable<LexicalDocument>,
  ): Promise<void> {
    assertSpaceContext(space);
    const replacement: LexicalDocument[] = [];
    for await (const row of rows) replacement.push(structuredClone(row));
    this.#local.transaction(() => {
      this.#local.database
        .prepare("DELETE FROM local_lexical_fts WHERE space_key = ?")
        .run(space.spaceId);
      const insert = this.#local.database.prepare(
        `INSERT INTO local_lexical_fts(
           space_key, document_id, title, body, metadata_json, generation
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const document of replacement) {
        insert.run(
          space.spaceId,
          document.id,
          document.title ?? "",
          document.body,
          JSON.stringify(document.metadata),
          document.generation,
        );
      }
    });
  }

  close(): void {
    this.#local.close();
  }
}

function tokenize(input: string): string[] {
  return input.toLocaleLowerCase("en-US").match(/[\p{L}\p{N}_-]+/gu) ?? [];
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function quoteFtsTerm(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

function metadataMatches(
  actual: Readonly<Record<string, JsonValue>>,
  expected: Readonly<Record<string, JsonValue>> | undefined,
): boolean {
  if (expected === undefined) return true;
  return Object.entries(expected).every(
    ([key, value]) =>
      key in actual &&
      canonicalJson(actual[key] ?? null) === canonicalJson(value),
  );
}
