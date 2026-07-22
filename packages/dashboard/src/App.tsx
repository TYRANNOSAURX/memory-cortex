import { BackupList } from "./components/BackupList.js";
import { DashboardShell } from "./components/DashboardShell.js";
import { HealthBand } from "./components/HealthBand.js";
import { ApiError, LoadingState } from "./components/OperationalStates.js";
import { SearchPlayground } from "./components/SearchPlayground.js";
import { SourceTable } from "./components/SourceTable.js";
import { CortexIcon } from "./icons.js";
import { useDashboard } from "./use-dashboard.js";

export function App() {
  const { bootstrap, loading, errorCode, client } = useDashboard();

  if (loading) {
    return (
      <div className="boot-state">
        <CortexIcon />
        <LoadingState label="Loading the authenticated space…" />
      </div>
    );
  }
  if (bootstrap === null) {
    return (
      <div className="boot-state">
        <CortexIcon />
        <ApiError code={errorCode ?? "dashboard_unavailable"} />
      </div>
    );
  }

  return (
    <DashboardShell bootstrap={bootstrap}>
      <HealthBand overview={bootstrap.overview} />
      <SearchPlayground client={client} />
      <div className="lower-grid">
        <SourceTable sources={bootstrap.overview.sources} />
        <BackupList backups={bootstrap.overview.backups} />
      </div>
    </DashboardShell>
  );
}
