# `@memory-cortex/dashboard`

Optional read-only operations and search UI for one authenticated Memory Cortex
space. It is deliberately not a database console or connector configuration
surface.

## Security boundary

- The browser calls only same-origin `/dashboard/v1/bootstrap` and
  `/dashboard/v1/search` endpoints.
- Authentication supplies one frozen `SpaceContext`. Browser requests contain
  no `spaceId`, principal, capability, connector credential, or backend name.
- Search is POST-only and requires an exact `Origin` plus an HttpOnly,
  `SameSite=Strict` double-submit CSRF token.
- The API accepts no mutation route. It maps internal failures to fixed codes
  and sends no CORS permission.
- The UI has no telemetry, analytics, remote fonts, local storage, session
  storage, or error-reporting service.
- Dashboard source imports no database, ledger, vector, object-store, connector
  state, or credential adapter. A composition root supplies a read-only
  `DashboardDataSource`.

The CSRF token is defense in depth, not authentication. The authenticator must
validate the real local or hosted session on every request. The static UI must
be served from the same origin with `dashboardStaticSecurityHeaders()`.

## Integration

```ts
import {
  DashboardApi,
  dashboardStaticSecurityHeaders,
} from "@memory-cortex/dashboard";

const api = new DashboardApi({
  origin: "https://memory.example",
  authenticator,
  dataSource,
});

const response = await api.handle(request);
```

`authenticator.authenticate()` returns a trusted `SpaceContext` created by the
same authentication composition root used for MCP. `dataSource.overview()` and
`dataSource.search()` receive that exact object. They must call public service
methods rather than storage adapters.

The Vite build is emitted to `dist/ui`. No fixture data is included in that
build. `pnpm --filter @memory-cortex/dashboard preview:fixture` is an explicitly
synthetic local visual-QA server and must never be exposed as an authenticated
deployment.

## Local gates

```sh
pnpm --filter @memory-cortex/dashboard typecheck
pnpm --filter @memory-cortex/dashboard test
pnpm --filter @memory-cortex/dashboard build
pnpm exec eslint packages/dashboard --max-warnings 0
pnpm exec prettier --check packages/dashboard
```
