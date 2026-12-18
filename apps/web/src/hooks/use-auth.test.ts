import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAuth } from "./use-auth";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const authenticatedPayload = {
  authenticated: true,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useAuth", () => {
  it("expires the session immediately and ignores a stale in-flight session check", async () => {
    let sessionCalls = 0;
    let resolveSecond: ((response: Response) => void) | undefined;

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/v1/auth/session")) {
        sessionCalls += 1;
        if (sessionCalls === 1) {
          return jsonResponse(authenticatedPayload);
        }
        return await new Promise<Response>((resolve) => {
          resolveSecond = resolve;
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useAuth());
    await waitFor(() => expect(result.current.state.status).toBe("authenticated"));

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(sessionCalls).toBe(2));
    await waitFor(() => expect(resolveSecond).toBeDefined());

    act(() => {
      result.current.expireSession();
    });
    expect(result.current.state.status).toBe("unauthenticated");

    await act(async () => {
      resolveSecond?.(jsonResponse(authenticatedPayload));
      await Promise.resolve();
    });

    expect(result.current.state.status).toBe("unauthenticated");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("makes repeated expireSession calls harmless and keeps the unauthenticated state", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/v1/auth/session")) {
        return jsonResponse(
          { error: { code: "UNAUTHORIZED", message: "Authentication required" } },
          401,
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useAuth());
    await waitFor(() => expect(result.current.state.status).toBe("unauthenticated"));
    const callCount = fetchMock.mock.calls.length;

    act(() => {
      result.current.expireSession();
      result.current.expireSession();
    });

    expect(result.current.state.status).toBe("unauthenticated");
    expect(fetchMock).toHaveBeenCalledTimes(callCount);
  });

  it("marks unauthenticated immediately on logout, deduplicates calls, and stays safe on failure", async () => {
    let logoutCalls = 0;
    let rejectLogout: ((reason?: unknown) => void) | undefined;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/v1/auth/session")) {
        return jsonResponse(authenticatedPayload);
      }
      if (url.endsWith("/api/v1/auth/logout")) {
        logoutCalls += 1;
        return await new Promise<Response>((_resolve, reject) => {
          rejectLogout = reject;
        });
      }
      if (url.endsWith("/api/v1/auth/login")) {
        return jsonResponse(authenticatedPayload);
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useAuth());
    await waitFor(() => expect(result.current.state.status).toBe("authenticated"));

    let firstLogout: Promise<void> | undefined;
    act(() => {
      firstLogout = result.current.logout();
      void result.current.logout();
    });

    expect(result.current.state.status).toBe("unauthenticated");
    expect(logoutCalls).toBe(1);

    await act(async () => {
      rejectLogout?.(new Error("Failed to fetch"));
      await firstLogout;
    });

    expect(result.current.state.status).toBe("unauthenticated");
    expect(logoutCalls).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.state.status).toBe("unauthenticated");

    await act(async () => {
      await result.current.login("workbench-password");
    });
    expect(result.current.state.status).toBe("authenticated");
    const callsAfterLogin = fetchMock.mock.calls.length;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(callsAfterLogin + 1));
    expect(result.current.state.status).toBe("authenticated");
  });
});
