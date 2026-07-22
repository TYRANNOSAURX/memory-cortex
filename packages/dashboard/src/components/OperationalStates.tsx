const ERROR_COPY: Readonly<Record<string, string>> = {
  authentication_required: "Authentication is required to view this space.",
  dashboard_forbidden: "This identity cannot read the dashboard.",
  dashboard_unavailable: "The dashboard read service is unavailable.",
  invalid_content_type: "The read service rejected the request format.",
  invalid_csrf: "The browser session could not be verified.",
  invalid_origin: "The request origin could not be verified.",
  invalid_request: "The read service rejected the search request.",
  response_invalid: "The read service returned an invalid response.",
};

export function LoadingState({ label }: { readonly label: string }) {
  return (
    <div className="operational-state" role="status">
      <span className="loading-mark" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

export function EmptyState({ children }: { readonly children: string }) {
  return <p className="empty-state">{children}</p>;
}

export function ApiError({ code }: { readonly code: string }) {
  return (
    <div className="api-error" role="alert">
      <strong>Read unavailable</strong>
      <span>{ERROR_COPY[code] ?? ERROR_COPY["dashboard_unavailable"]}</span>
      <code>{code}</code>
    </div>
  );
}
