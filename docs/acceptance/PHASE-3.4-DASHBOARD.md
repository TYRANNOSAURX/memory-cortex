# Phase 3.4 acceptance — optional read-only dashboard

Date: 2026-07-19

Status: **source-complete and locally accepted**. The optional dashboard has
not been deployed against a real hosted authentication session or production
data source; those remain environment-owned release-candidate gates.

## Accepted boundary

`@memory-cortex/dashboard` is a React/Vite UI plus a small Fetch-native API
handler. It is a read surface, not an administration console.

- The browser calls only fixed same-origin `/dashboard/v1/bootstrap` and
  `/dashboard/v1/search` paths.
- Authentication returns the frozen `SpaceContext` used by the host's MCP
  composition root. The browser receives a display name but no space ID,
  principal, capabilities, backend identity, or connector credentials.
- The same context object is passed to every injected `DashboardDataSource`
  read. Browser payloads cannot select or override a space.
- Search is POST-only. The handler requires an exact request URL origin, exact
  `Origin` header, JSON content type, bounded strict body, and matching
  HttpOnly `SameSite=Strict` double-submit CSRF tokens.
- Bootstrap requires operations read; search requires memory read. The API has
  no mutation route and returns fixed error codes without internal messages.
- Static guidance sets CSP, same-origin resource policy, no-referrer,
  no-sniff, anti-framing, and no-store headers. No CORS grant is emitted.
- Dashboard source imports no core, ledger, database, vector, object-store,
  connector-state, credential, local-runtime, or cloud-runtime adapter.
- The UI contains no telemetry, analytics, remote fonts, local storage,
  session storage, or error-reporting transport.

The synthetic preview is an out-of-production visual fixture. It is clearly
labeled in its console output and is not included in the production UI bundle.

## Automated evidence

```text
pnpm --filter @memory-cortex/dashboard typecheck   PASS
pnpm --filter @memory-cortex/dashboard test        PASS (14/14)
pnpm --filter @memory-cortex/dashboard build       PASS
pnpm exec eslint packages/dashboard --max-warnings 0  PASS
pnpm exec prettier --check packages/dashboard     PASS
```

The tests cover ambient-space identity, hidden identity fields, capability
checks, exact-origin enforcement, CSRF cookie/header pairing, client space
injection, malformed and oversized bodies/responses, fixed error mapping,
mutation rejection, CSP guidance, forbidden imports, and absence of browser
persistence/telemetry.

## Browser evidence

The production bundle was exercised against the real `DashboardApi` handler
and synthetic injected read source at `127.0.0.1`. Both the in-app Chromium
browser and the Playwright CLI completed bootstrap and POST search flows.

- Desktop viewport: 1536 × 1024.
- Mobile viewport: 390 × 844.
- Desktop search: exact and semantic groups returned; exact provenance opened;
  semantic rows remained dense/collapsed by default.
- Mobile menu: opened and closed; current authenticated display name and all
  section links were present.
- Mobile search: POST completed and provenance rendered.
- Responsive check: `documentElement.scrollWidth === clientWidth === 390`;
  the desktop rail was hidden and bottom navigation displayed.
- Sources and backups were verified in the accessibility tree at both sizes.
- No browser console warnings or errors remained.

Artifacts from the final QA run:

- Desktop implementation:
  `output/playwright/dashboard/.playwright-cli/page-2026-07-19T18-28-30-579Z.png`
- Mobile implementation:
  `output/playwright/dashboard/.playwright-cli/page-2026-07-19T18-26-37-271Z.png`
- Design concepts: `docs/design/dashboard-desktop-concept.png` and
  `docs/design/dashboard-mobile-concept.png`

The browser pass found and closed one real defect: native `fetch` had been
stored as an object method, causing Chromium to throw an illegal invocation
before bootstrap left the page. The client now binds the host function to its
browser realm. Unit-only testing did not expose that engine behavior.

## Fidelity ledger

| Inventory | Concept | Implementation | Result |
| --- | --- | --- | --- |
| Shell | 216 px rail, open white canvas | 216 px fixed rail; 1320 px bounded canvas | Match |
| Palette | White, graphite, cool hairlines, deep teal | Exact design tokens; no gradients or shadows | Match |
| Health | One horizontal integrity/service band | Ledger chain plus independently labeled component cells | Match; component labels use real public read-model terms |
| Search | Single bounded query, separate result kinds | POST search; exact/semantic never blend scores | Match |
| Provenance | Selected exact row exposes source evidence | Source, document, fact/chunk, observed time, and hash | Match |
| Semantic density | Compact collapsed rows | First semantic row is collapsed by default; all rows remain scan-dense | Match |
| Lower data | Sources and verified backups | Responsive table/definition rows with status text and counts | Match |
| Mobile | Compact header, health, search, fixed navigation | 44 px targets, menu disclosure, four-item bottom navigation | Match; Health remains in the menu rather than a fifth cramped bottom item |
| Typography | Technical values use mono; product chrome stays legible | System sans plus system mono; no remote requests | Match with deliberate sans-first readability |

## Copy decisions

- “Memory overview,” “Read only,” “System healthy,” “Current space,” “Exact
  matches,” “Semantic matches,” “Sources,” and “Verified backups” remain.
- “Chain integrity” is rendered as “Ledger chain” inside the broader “System
  health” section to avoid claiming that a chain hash alone proves every
  service healthy.
- “Personal Cortex” is fixture display data supplied by authentication, not a
  product default or client-side selector.
- No concept-only refresh button was implemented because refreshing state is a
  browser/navigation concern and the surface has no mutation controls.

## Remaining RC gates

1. Bind a real local and hosted authenticator to the same `SpaceContext`
   composition roots used by MCP.
2. Adapt public health/search/source/backup service reads into a real
   `DashboardDataSource` without importing storage adapters.
3. Repeat the CSRF, CSP, cross-space, and responsive checks behind the actual
   TLS reverse proxy.
4. Confirm deployment headers are not weakened or duplicated by that proxy.
5. Run accessibility review with a human screen-reader user before presenting
   the dashboard as an accessibility-certified surface.
