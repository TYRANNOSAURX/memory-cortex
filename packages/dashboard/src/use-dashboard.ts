import { useEffect, useMemo, useState } from "react";
import { DashboardClient, DashboardClientError } from "./client.js";
import type { DashboardBootstrapResponse } from "./types.js";

export interface DashboardLoadState {
  readonly bootstrap: DashboardBootstrapResponse | null;
  readonly loading: boolean;
  readonly errorCode: string | null;
  readonly client: DashboardClient;
}

export function useDashboard(): DashboardLoadState {
  const client = useMemo(() => new DashboardClient(), []);
  const [bootstrap, setBootstrap] = useState<DashboardBootstrapResponse | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [errorCode, setErrorCode] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void client
      .bootstrap(controller.signal)
      .then((value) => {
        setBootstrap(value);
        setErrorCode(null);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setErrorCode(
          error instanceof DashboardClientError
            ? error.code
            : "dashboard_unavailable",
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [client]);

  return { bootstrap, loading, errorCode, client };
}
