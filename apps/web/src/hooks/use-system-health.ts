import type { HealthResponse } from "@ai-os/shared";
import { useCallback, useEffect, useState } from "react";
import { apiClient } from "@/lib/api";

export type SystemHealthState =
  | { status: "loading" }
  | { status: "ready"; health: HealthResponse }
  | { status: "unreachable"; message: string };

export interface UseSystemHealthResult {
  state: SystemHealthState;
  refresh: () => void;
}

export function useSystemHealth(): UseSystemHealthResult {
  const [state, setState] = useState<SystemHealthState>({ status: "loading" });
  const [refreshToken, setRefreshToken] = useState(0);

  const refresh = useCallback(() => {
    setState({ status: "loading" });
    setRefreshToken((value) => value + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;

    apiClient.system
      .health()
      .then((health) => {
        if (!cancelled) {
          setState({ status: "ready", health });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          const message = error instanceof Error ? error.message : "Unknown error";
          setState({ status: "unreachable", message });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [refreshToken]);

  return { state, refresh };
}
