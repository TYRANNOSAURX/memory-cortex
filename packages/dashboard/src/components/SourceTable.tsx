import { formatCount, formatTimestamp } from "../format.js";
import type { DashboardSource } from "../types.js";
import { EmptyState } from "./OperationalStates.js";
import { StatusMark } from "./StatusMark.js";

export function SourceTable({
  sources,
}: {
  readonly sources: readonly DashboardSource[];
}) {
  return (
    <section
      className="lower-section"
      id="sources"
      aria-labelledby="sources-title"
    >
      <div className="section-heading compact-heading">
        <div>
          <p className="eyebrow">Ingestion</p>
          <h2 id="sources-title">Sources</h2>
        </div>
        <span className="section-count">{sources.length}</span>
      </div>
      {sources.length === 0 ? (
        <EmptyState>No sources are visible to this identity.</EmptyState>
      ) : (
        <div className="source-table-wrap">
          <table className="source-table">
            <thead>
              <tr>
                <th scope="col">Source</th>
                <th scope="col">Type</th>
                <th scope="col">Last sync</th>
                <th scope="col">Documents</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {sources.map((source) => (
                <tr key={`${source.type}:${source.name}`}>
                  <th scope="row" data-label="Source">
                    {source.name}
                  </th>
                  <td data-label="Type">{source.type}</td>
                  <td data-label="Last sync">
                    {formatTimestamp(source.lastSyncAt)}
                  </td>
                  <td data-label="Documents" className="mono-value">
                    {formatCount(source.documentCount)}
                  </td>
                  <td data-label="Status">
                    <StatusMark status={source.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
