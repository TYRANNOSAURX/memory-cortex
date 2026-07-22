# Dashboard design specification

Source concepts:

- `dashboard-desktop-concept.png` at 1536 × 1024
- `dashboard-mobile-concept.png` at 852 × 1844, interpreted at a 390 px CSS viewport

The dashboard is a read-only operational surface for one authenticated space.
It is not a marketing page and it never receives connector or provider
credentials.

## Visible copy and information architecture

Desktop navigation: Memory Cortex; current space; Overview; Search; Sources;
Backups; Health. Header: Memory overview; Read only; System healthy; last
updated time. Main content order: chain integrity and component health band;
search field; exact matches; semantic matches; source table; verified backup
list.

Mobile retains the same hierarchy, with a compact header/menu and fixed bottom
navigation. Sources and backups continue below search results rather than being
compressed into unreadable side-by-side tables.

No other above-the-fold labels, badges, metrics, calls to action, or mutation
controls are allowed.

## Design tokens

- Canvas and surfaces: true white `#ffffff`.
- Primary text: graphite `#121618`.
- Muted text: `#657076`.
- Hairlines: cool gray `#dce2e5`.
- Subtle selected fill: `#f2fbfb`.
- Primary accent: deep teal `#087b7b`; focus ring `#0b8f8f`.
- Healthy: `#16883a`; warning: `#b86600`; unavailable: `#b42318`.
- Radius: 8 px on inputs, selected results, and bounded status surfaces; tables
  and navigation use square/open geometry.
- Shadows: none. Elevation is expressed with borders and spacing.
- Spacing scale: 4, 8, 12, 16, 24, 32, 40 px.
- Motion: 140 ms color/border transitions only; disabled under
  `prefers-reduced-motion`.

Typography uses local system fonts only so the dashboard emits no font or
analytics requests. Product chrome and headings use `ui-sans-serif`; hashes,
times, scores, paths, and technical values use `ui-monospace`. Control text is
explicitly sized; no browser-default typography is permitted.

## Component inventory

- `DashboardShell`: desktop rail, mobile header, bottom navigation, main region.
- `SpaceIdentity`: authenticated display name only; not a cross-space picker.
- `HealthBand`: chain head/height plus service component statuses.
- `SearchPlayground`: bounded query input, submit/clear controls, loading/error
  states, exact and semantic groups.
- `ResultRow`: title, excerpt, score, source summary, selected state.
- `ProvenancePanel`: disclosure region for source, document ID, fact/chunk ID,
  timestamp, and hash; long values wrap without horizontal scrolling.
- `SourceTable`: source, type, last sync, document count, status. Mobile rows use
  a definition-list layout while preserving the same fields.
- `BackupList`: created time, snapshot ID, chain height, bytes, verified state.
- `StatusMark` and small inline SVG icons: consistent 1.75 px strokes,
  `currentColor`, 20 px desktop / 22 px mobile.
- `LoadingState`, `EmptyState`, and `ApiError`: text-only operational states;
  never synthetic success data.

`App` only composes features. API parsing, selection state, search state,
formatting, icons, and feature components live in separate modules.

## Container and responsive model

Desktop uses a 216 px fixed rail and one open main canvas with a maximum
content width of 1320 px. The health band is one bordered horizontal region;
search results are open rows; sources/backups form a 1:1 lower split. There is
no nested card grid.

Below 760 px the rail disappears, the header and bottom navigation appear,
health becomes a two-column band, provenance collapses by default, and tables
become labeled rows. Touch targets are at least 44 px. The document never
scrolls horizontally.

## Data and security behavior

The browser talks only to the same-origin `/dashboard/v1` read API. Bootstrap
returns one authenticated space and a per-session CSRF token. Search uses POST
to keep queries out of URLs and requires exact Origin plus a same-site
double-submit CSRF token. The frontend sets no analytics, logging, or error
reporting endpoints and does not use local storage. API errors are reduced to
fixed codes before rendering.

The server applies the same immutable `SpaceContext` used by MCP. Browser
payloads contain no space selector. Dashboard code imports no ledger, database,
vector, object-store, connector-state, or credential adapter.

## Verification inventory

Desktop target: 1536 × 1024. Mobile target: 390 × 844. Verify copy, rail/header
geometry, true-white palette, health band anatomy, selected exact result and
provenance, semantic row density, lower tables, typography, focus treatment,
menu/search/provenance interactions, empty/error states, reduced motion, and
zero horizontal overflow.
