import { useCallback, useEffect, useRef, useState } from "react";
import { apiClient } from "@/lib/api";

export type AuthState =
  | { status: "loading" }
  | { status: "authenticated"; expiresAt: string }
  | { status: "unauthenticated" };

export interface UseAuthResult {
  state: AuthState;
  login: (password: string) => Promise<void>;
  logout: () => Promise<void>;
  expireSession: () => void;
}

const SESSION_RECHECK_INTERVAL_MS = 60_000;

export function useAuth(): UseAuthResult {
  const [state, setState] = useState<AuthState>({ status: "loading" });
  const stateRef = useRef<AuthState>({ status: "loading" });
  const authEpochRef = useRef(0);
  const logoutInFlightRef = useRef(false);
  const sessionChecksDisabledRef = useRef(false);

  const updateState = useCallback((next: AuthState): void => {
    stateRef.current = next;
    setState(next);
  }, []);

  useEffect(() => {
    let cancelled = false;

    const checkSession = async (): Promise<void> => {
      if (logoutInFlightRef.current || sessionChecksDisabledRef.current) {
        return;
      }
      const epoch = authEpochRef.current;
      try {
        const session = await apiClient.auth.session();
        if (!cancelled && epoch === authEpochRef.current && !logoutInFlightRef.current) {
          updateState({ status: "authenticated", expiresAt: session.expiresAt });
        }
      } catch {
        if (!cancelled && epoch === authEpochRef.current) {
          updateState({ status: "unauthenticated" });
        }
      }
    };

    void checkSession();

    const onFocus = (): void => {
      void checkSession();
    };
    const onVisibilityChange = (): void => {
      if (document.visibilityState === "visible") {
        void checkSession();
      }
    };

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const timer = window.setInterval(() => {
      void checkSession();
    }, SESSION_RECHECK_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.clearInterval(timer);
    };
  }, [updateState]);

  const login = useCallback(
    async (password: string): Promise<void> => {
      const session = await apiClient.auth.login(password);
      sessionChecksDisabledRef.current = false;
      authEpochRef.current += 1;
      updateState({ status: "authenticated", expiresAt: session.expiresAt });
    },
    [updateState],
  );

  const logout = useCallback(async (): Promise<void> => {
    if (logoutInFlightRef.current) {
      return;
    }
    logoutInFlightRef.current = true;
    sessionChecksDisabledRef.current = true;
    authEpochRef.current += 1;
    const epoch = authEpochRef.current;
    updateState({ status: "unauthenticated" });
    try {
      await apiClient.auth.logout();
    } catch {
      // Logout failures must keep the workbench in a safe unauthenticated state.
    } finally {
      logoutInFlightRef.current = false;
      if (authEpochRef.current === epoch) {
        authEpochRef.current += 1;
        updateState({ status: "unauthenticated" });
      }
    }
  }, [updateState]);

  const expireSession = useCallback((): void => {
    if (stateRef.current.status === "unauthenticated") {
      return;
    }
    authEpochRef.current += 1;
    updateState({ status: "unauthenticated" });
  }, [updateState]);

  return { state, login, logout, expireSession };
}
