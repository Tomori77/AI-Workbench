import type { DeploymentStepId } from "./types.js";

export type DeploymentErrorCode =
  | "INVALID_INPUT"
  | "PLAN_NOT_FOUND"
  | "PLAN_MISMATCH"
  | "CONFIRMATION_REQUIRED"
  | "TOKEN_INVALID"
  | "ACCOUNT_ACCESS_DENIED"
  | "CLOUDFLARE_API_ERROR"
  | "WORKERS_DEV_SUBDOMAIN_UNAVAILABLE"
  | "WORKSPACE_ERROR"
  | "RESOURCE_CONFLICT"
  | "BUILD_FAILED"
  | "D1_CREATE_FAILED"
  | "MIGRATIONS_FAILED"
  | "DEPLOY_FAILED"
  | "SECRET_SET_FAILED"
  | "ONLINE_VERIFICATION_FAILED"
  | "DEPLOYED_VERSION_UNAVAILABLE"
  | "UPDATE_NOT_AVAILABLE"
  | "UPDATE_CHECK_FAILED"
  | "UPDATE_SELECTION_INVALID"
  | "UPDATE_INCOMPATIBLE"
  | "UPDATE_FAILED"
  | "STEP_FAILED"
  | "NOT_IMPLEMENTED";

export interface DeploymentErrorOptions {
  readonly step?: DeploymentStepId;
  readonly httpStatus?: number;
}

/**
 * Error type safe to show to the caller. Messages must never contain tokens,
 * passwords, password hashes, provider keys, cookies, or raw request bodies.
 */
export class DeploymentError extends Error {
  readonly code: DeploymentErrorCode;
  readonly step?: DeploymentStepId;
  readonly httpStatus?: number;

  constructor(code: DeploymentErrorCode, message: string, options: DeploymentErrorOptions = {}) {
    super(message);
    this.name = "DeploymentError";
    this.code = code;
    if (options.step !== undefined) {
      this.step = options.step;
    }
    if (options.httpStatus !== undefined) {
      this.httpStatus = options.httpStatus;
    }
  }
}

export function isDeploymentError(error: unknown): error is DeploymentError {
  return error instanceof DeploymentError;
}
