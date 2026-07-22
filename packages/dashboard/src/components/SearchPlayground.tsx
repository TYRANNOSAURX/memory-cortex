import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { DashboardClient, DashboardClientError } from "../client.js";
import { formatTimestamp, score } from "../format.js";
import { ChevronIcon, CloseIcon, SearchIcon } from "../icons.js";
import type {
  DashboardProvenance,
  DashboardSearchHit,
  DashboardSearchResponse,
} from "../types.js";
import { ApiError, EmptyState, LoadingState } from "./OperationalStates.js";

function ProvenancePanel({
  provenance,
}: {
  readonly provenance: readonly DashboardProvenance[];
}) {
  if (provenance.length === 0) {
    return <EmptyState>No provenance was returned for this result.</EmptyState>;
  }
  return (
    <div className="provenance-list">
      {provenance.map((item, index) => (
        <dl key={`${item.sourceId}:${item.observedAt}:${index}`}>
          <div>
            <dt>Source</dt>
            <dd>{item.sourceId}</dd>
          </div>
          <div>
            <dt>Document</dt>
            <dd className="mono-wrap">{item.documentId}</dd>
          </div>
          <div>
            <dt>Fact / chunk</dt>
            <dd className="mono-wrap">{item.factOrChunkId ?? "—"}</dd>
          </div>
          <div>
            <dt>Observed</dt>
            <dd>{formatTimestamp(item.observedAt)}</dd>
          </div>
          <div>
            <dt>Hash</dt>
            <dd className="mono-wrap">{item.hash ?? "—"}</dd>
          </div>
        </dl>
      ))}
    </div>
  );
}

function ResultRow({
  hit,
  kind,
  selected,
  onSelect,
}: {
  readonly hit: DashboardSearchHit;
  readonly kind: "exact" | "semantic";
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const panelId = useId();
  return (
    <article className={`result-row${selected ? " selected" : ""}`}>
      <button
        type="button"
        className="result-select"
        aria-expanded={selected}
        aria-controls={panelId}
        onClick={onSelect}
      >
        <span className="result-topline">
          <strong>{hit.title ?? "Untitled memory"}</strong>
          <span className="result-score">
            {kind === "exact" ? "rank" : "similarity"} {score(hit.score)}
          </span>
        </span>
        <span className="result-excerpt">{hit.excerpt}</span>
        <span className="result-meta">
          <span>{hit.source}</span>
          <code>{hit.documentId}</code>
          <ChevronIcon />
        </span>
      </button>
      <div id={panelId} className="provenance-panel" hidden={!selected}>
        <h4>Provenance</h4>
        <ProvenancePanel provenance={hit.provenance} />
      </div>
    </article>
  );
}

function ResultGroup({
  title,
  kind,
  hits,
}: {
  readonly title: string;
  readonly kind: "exact" | "semantic";
  readonly hits: readonly DashboardSearchHit[];
}) {
  const defaultSelection = kind === "exact" ? 0 : -1;
  const [selected, setSelected] = useState(defaultSelection);
  useEffect(() => setSelected(defaultSelection), [defaultSelection, hits]);

  return (
    <section className="result-group" aria-labelledby={`${kind}-title`}>
      <div className="result-group-title">
        <h3 id={`${kind}-title`}>{title}</h3>
        <span>{hits.length}</span>
      </div>
      {hits.length === 0 ? (
        <EmptyState>{`No ${kind} matches.`}</EmptyState>
      ) : (
        <div className="result-list">
          {hits.map((hit, index) => (
            <ResultRow
              key={`${hit.documentId}:${index}`}
              hit={hit}
              kind={kind}
              selected={selected === index}
              onSelect={() => setSelected(selected === index ? -1 : index)}
            />
          ))}
        </div>
      )}
    </section>
  );
}

export function SearchPlayground({
  client,
}: {
  readonly client: DashboardClient;
}) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<DashboardSearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const activeRequest = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      activeRequest.current?.abort();
    },
    [],
  );

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const normalized = query.trim();
    if (normalized.length === 0 || normalized.length > 512) return;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setLoading(true);
    setErrorCode(null);
    try {
      setResult(await client.search(normalized, 10, controller.signal));
    } catch (error) {
      if (controller.signal.aborted) return;
      setResult(null);
      setErrorCode(
        error instanceof DashboardClientError
          ? error.code
          : "dashboard_unavailable",
      );
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  function clear(): void {
    activeRequest.current?.abort();
    setQuery("");
    setResult(null);
    setErrorCode(null);
    setLoading(false);
  }

  return (
    <section
      className="search-section"
      id="search"
      aria-labelledby="search-title"
    >
      <div className="section-heading">
        <div>
          <p className="eyebrow">Read surface</p>
          <h2 id="search-title">Search memory</h2>
        </div>
        <p>
          Exact and semantic results stay separate. Select a row to inspect its
          source.
        </p>
      </div>
      <form className="search-form" onSubmit={(event) => void submit(event)}>
        <label htmlFor="memory-query">Search this space</label>
        <div className="search-control">
          <SearchIcon />
          <input
            id="memory-query"
            type="search"
            value={query}
            maxLength={512}
            placeholder="Search decisions, sessions, and connected sources"
            autoComplete="off"
            onChange={(event) => setQuery(event.target.value)}
          />
          {query.length > 0 ? (
            <button type="button" className="clear-query" onClick={clear}>
              <CloseIcon />
              <span className="visually-hidden">Clear search</span>
            </button>
          ) : null}
          <button type="submit" disabled={loading || query.trim().length === 0}>
            Search
          </button>
        </div>
      </form>
      {loading ? <LoadingState label="Searching this space…" /> : null}
      {errorCode !== null ? <ApiError code={errorCode} /> : null}
      {!loading && result !== null ? (
        <div className="search-results" aria-live="polite">
          {result.partial ? (
            <p className="partial-warning">Partial results returned.</p>
          ) : null}
          <div className="search-columns">
            <ResultGroup
              title="Exact matches"
              kind="exact"
              hits={result.exact}
            />
            <ResultGroup
              title="Semantic matches"
              kind="semantic"
              hits={result.semantic}
            />
          </div>
        </div>
      ) : null}
      {!loading && result === null && errorCode === null ? (
        <EmptyState>
          Run a search to inspect exact matches, semantic matches, and
          provenance.
        </EmptyState>
      ) : null}
    </section>
  );
}
