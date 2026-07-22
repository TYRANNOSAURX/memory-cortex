import { formatCount, shortHash } from "../format.js";
import { HealthIcon, ShieldIcon } from "../icons.js";
import type { DashboardOverview } from "../types.js";
import { StatusMark } from "./StatusMark.js";

export function HealthBand({
  overview,
}: {
  readonly overview: DashboardOverview;
}) {
  return (
    <section
      className="health-section"
      id="health"
      aria-labelledby="health-title"
    >
      <div className="section-heading compact-heading">
        <div>
          <p className="eyebrow">Integrity</p>
          <h2 id="health-title">System health</h2>
        </div>
        <StatusMark status={overview.status} />
      </div>
      <div className="health-band">
        <div className="chain-health">
          <ShieldIcon />
          <div>
            <span>Ledger chain</span>
            <strong>{formatCount(overview.chain.sequence)} entries</strong>
            <code title={overview.chain.head ?? "No chain head"}>
              {shortHash(overview.chain.head)}
            </code>
          </div>
        </div>
        <div className="component-health" role="list">
          {overview.components.map((component) => (
            <div key={`${component.name}:${component.code}`} role="listitem">
              <HealthIcon />
              <span>{component.name}</span>
              <StatusMark status={component.status} />
              <code>{component.code}</code>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
