import type {
  JsonValue,
  LexicalDocument,
  LexicalHit,
  LexicalMutation,
  LexicalQuery,
  LexicalStore,
  SpaceContext,
} from "@memory-cortex/contracts";

import { cloneJson, metadataMatches, scopeKey } from "./shared.js";

export class InMemoryLexicalStore implements LexicalStore {
  readonly #spaces = new Map<string, Map<string, LexicalDocument>>();

  async apply(space: SpaceContext, mutation: LexicalMutation): Promise<void> {
    const documents = this.#documents(space);
    if (mutation.type === "delete") {
      for (const id of mutation.ids) documents.delete(id);
      return;
    }
    for (const document of mutation.documents) {
      documents.set(document.id, copyDocument(document));
    }
  }

  async search(
    space: SpaceContext,
    query: LexicalQuery,
  ): Promise<readonly LexicalHit[]> {
    const terms = unique(tokenize(query.query));
    const matches = [...this.#documents(space).values()]
      .filter((document) => metadataMatches(document.metadata, query.metadata))
      .map((document) => scoreDocument(document, terms))
      .filter((hit): hit is Omit<LexicalHit, "rank"> => hit !== null)
      .sort(
        (left, right) =>
          right.score - left.score || left.id.localeCompare(right.id),
      )
      .slice(0, query.limit);
    return matches.map((hit, index) => ({ ...hit, rank: index + 1 }));
  }

  async rebuild(
    space: SpaceContext,
    rows: AsyncIterable<LexicalDocument>,
  ): Promise<void> {
    const replacement = new Map<string, LexicalDocument>();
    for await (const row of rows) replacement.set(row.id, copyDocument(row));
    this.#spaces.set(scopeKey(space), replacement);
  }

  #documents(space: SpaceContext): Map<string, LexicalDocument> {
    const key = scopeKey(space);
    const existing = this.#spaces.get(key);
    if (existing !== undefined) return existing;
    const created = new Map<string, LexicalDocument>();
    this.#spaces.set(key, created);
    return created;
  }
}

function tokenize(input: string): string[] {
  return input.toLocaleLowerCase("en-US").match(/[\p{L}\p{N}_-]+/gu) ?? [];
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function scoreDocument(
  document: LexicalDocument,
  terms: readonly string[],
): Omit<LexicalHit, "rank"> | null {
  const bodyTerms = tokenize(document.body);
  const titleTerms = tokenize(document.title ?? "");
  const matchedTerms: string[] = [];
  let score = 0;
  for (const term of terms) {
    const bodyCount = bodyTerms.filter(
      (candidate) => candidate === term,
    ).length;
    const titleCount = titleTerms.filter(
      (candidate) => candidate === term,
    ).length;
    if (bodyCount + titleCount > 0) matchedTerms.push(term);
    score += bodyCount + titleCount * 2;
  }
  if (matchedTerms.length === 0) return null;
  return {
    id: document.id,
    score,
    matchedTerms,
    metadata: cloneJson(document.metadata as JsonValue) as Record<
      string,
      JsonValue
    >,
  };
}

function copyDocument(document: LexicalDocument): LexicalDocument {
  return {
    ...document,
    metadata: cloneJson(document.metadata as JsonValue) as Record<
      string,
      JsonValue
    >,
  };
}
