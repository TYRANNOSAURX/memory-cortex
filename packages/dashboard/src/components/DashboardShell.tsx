import { useState, type ReactNode } from "react";
import { formatTimestamp } from "../format.js";
import {
  BackupIcon,
  CloseIcon,
  CortexIcon,
  HealthIcon,
  MenuIcon,
  OverviewIcon,
  SearchIcon,
  SourcesIcon,
} from "../icons.js";
import type { DashboardBootstrapResponse } from "../types.js";
import { StatusMark } from "./StatusMark.js";

const navigation = [
  { href: "#overview", label: "Overview", Icon: OverviewIcon },
  { href: "#search", label: "Search", Icon: SearchIcon },
  { href: "#sources", label: "Sources", Icon: SourcesIcon },
  { href: "#backups", label: "Backups", Icon: BackupIcon },
  { href: "#health", label: "Health", Icon: HealthIcon },
] as const;

export function DashboardShell({
  bootstrap,
  children,
}: {
  readonly bootstrap: DashboardBootstrapResponse;
  readonly children: ReactNode;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const { overview } = bootstrap;

  return (
    <div className="dashboard-shell">
      <aside className="desktop-rail">
        <a
          className="brand"
          href="#overview"
          aria-label="Memory Cortex overview"
        >
          <CortexIcon className="brand-icon" />
          <span>Memory Cortex</span>
        </a>
        <div className="space-identity">
          <span>Current space</span>
          <strong>{bootstrap.space.displayName}</strong>
        </div>
        <nav aria-label="Dashboard sections">
          {navigation.map(({ href, label, Icon }, index) => (
            <a
              key={href}
              className={index === 0 ? "active" : undefined}
              href={href}
            >
              <Icon />
              <span>{label}</span>
            </a>
          ))}
        </nav>
        <div className="rail-foot">
          <span>Protocol v1</span>
          <span>Read-only surface</span>
        </div>
      </aside>

      <header className="mobile-header">
        <a
          className="mobile-brand"
          href="#overview"
          aria-label="Memory Cortex overview"
        >
          <CortexIcon />
          <span>Memory Cortex</span>
        </a>
        <button
          type="button"
          className="icon-button"
          aria-label={menuOpen ? "Close navigation" : "Open navigation"}
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((value) => !value)}
        >
          {menuOpen ? <CloseIcon /> : <MenuIcon />}
        </button>
        {menuOpen ? (
          <nav className="mobile-menu" aria-label="Dashboard menu">
            <div>
              <span>Current space</span>
              <strong>{bootstrap.space.displayName}</strong>
            </div>
            {navigation.map(({ href, label, Icon }) => (
              <a key={href} href={href} onClick={() => setMenuOpen(false)}>
                <Icon />
                <span>{label}</span>
              </a>
            ))}
          </nav>
        ) : null}
      </header>

      <div className="dashboard-content">
        <header className="page-header" id="overview">
          <div>
            <p className="eyebrow">Operational memory</p>
            <h1>Memory overview</h1>
          </div>
          <div className="page-status">
            <span className="read-only-badge">Read only</span>
            <StatusMark
              status={overview.status}
              label={
                overview.status === "healthy"
                  ? "System healthy"
                  : `System ${overview.status}`
              }
            />
            <span className="updated-at">
              Updated {formatTimestamp(overview.updatedAt)}
            </span>
          </div>
        </header>
        <main>{children}</main>
      </div>

      <nav className="bottom-nav" aria-label="Dashboard sections">
        {navigation.slice(0, 4).map(({ href, label, Icon }) => (
          <a key={href} href={href}>
            <Icon />
            <span>{label}</span>
          </a>
        ))}
      </nav>
    </div>
  );
}
