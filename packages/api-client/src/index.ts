import {
  API_BASE_PATH,
  apiErrorResponseSchema,
  healthResponseSchema,
  type HealthResponse,
} from "@ai-os/shared";

export interface ApiClientOptions {
  /** Base URL of the API (e.g. "http://localhost:3001"). Defaults to same-origin. */
  baseUrl?: string;
  /** Custom fetch implementation, mainly for tests. */
  fetch?: typeof globalThis.fetch;
}

export interface ApiClientErrorOptions {
  message: string;
  status: number;
  code?: string;
  details?: unknown;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: unknown;

  constructor(options: ApiClientErrorOptions) {
    super(options.message);
    this.name = "ApiClientError";
    this.status = options.status;
    this.code = options.code;
    this.details = options.details;
  }
}

export interface ApiClient {
  readonly system: {
    health(): Promise<HealthResponse>;
  };
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");

  // Resolve fetch at call time so tests and polyfills can replace it after creation.
  const request = async (path: string, init?: RequestInit): Promise<Response> => {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    return fetchImpl(`${baseUrl}${path}`, init);
  };

  return {
    system: {
      async health(): Promise<HealthResponse> {
        const response = await request(`${API_BASE_PATH}/system/health`, {
          headers: { accept: "application/json" },
        });
        const payload: unknown = await response.json().catch(() => undefined);

        // 503 still carries a valid health document describing a degraded service.
        if (response.ok || response.status === 503) {
          const parsed = healthResponseSchema.safeParse(payload);
          if (parsed.success) {
            return parsed.data;
          }
        }

        const errorPayload = apiErrorResponseSchema.safeParse(payload);
        if (errorPayload.success) {
          throw new ApiClientError({
            message: errorPayload.data.error.message,
            status: response.status,
            code: errorPayload.data.error.code,
            details: errorPayload.data.error.details,
          });
        }

        throw new ApiClientError({
          message: `Request failed with status ${response.status}`,
          status: response.status,
        });
      },
    },
  };
}
