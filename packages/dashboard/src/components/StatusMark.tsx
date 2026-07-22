import type { DashboardHealthStatus } from "../types.js";

export function StatusMark({
  status,
  label,
}: {
  readonly status: DashboardHealthStatus;
  readonly label?: string;
}) {
  return (
    <span className={`status-mark status-${status}`}>
      <span className="status-dot" aria-hidden="true" />
      <span>{label ?? status}</span>
    </span>
  );
}
