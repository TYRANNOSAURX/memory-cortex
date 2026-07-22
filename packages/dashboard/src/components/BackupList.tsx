import { formatBytes, formatCount, formatTimestamp } from "../format.js";
import { ShieldIcon } from "../icons.js";
import type { DashboardBackup } from "../types.js";
import { EmptyState } from "./OperationalStates.js";

export function BackupList({
  backups,
}: {
  readonly backups: readonly DashboardBackup[];
}) {
  return (
    <section
      className="lower-section"
      id="backups"
      aria-labelledby="backups-title"
    >
      <div className="section-heading compact-heading">
        <div>
          <p className="eyebrow">Recovery</p>
          <h2 id="backups-title">Verified backups</h2>
        </div>
        <span className="section-count">{backups.length}</span>
      </div>
      {backups.length === 0 ? (
        <EmptyState>No verified backup receipts are visible.</EmptyState>
      ) : (
        <div className="backup-list">
          {backups.map((backup) => (
            <article key={backup.snapshotId}>
              <ShieldIcon />
              <div className="backup-primary">
                <strong>{formatTimestamp(backup.createdAt)}</strong>
                <code>{backup.snapshotId}</code>
              </div>
              <dl>
                <div>
                  <dt>Height</dt>
                  <dd>{formatCount(backup.chainHeight)}</dd>
                </div>
                <div>
                  <dt>Stored</dt>
                  <dd>{formatBytes(backup.storedBytes)}</dd>
                </div>
                <div>
                  <dt>Integrity</dt>
                  <dd className={backup.verified ? "verified" : "not-verified"}>
                    {backup.verified ? "Verified" : "Unverified"}
                  </dd>
                </div>
              </dl>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
