/**
 * Runtime-safe Core entry for edge/Worker composition roots.
 * Excludes Node-only environment file loading (`dotenv`) while preserving the same contracts.
 */
export {
  AppError,
  HTTP_STATUS_BY_ERROR_CODE,
  isAppError,
  toErrorPayload,
  type AppErrorOptions,
  type ErrorPayload,
} from "./errors.js";
export {
  ModuleConfigError,
  ModuleLifecycleError,
  ModuleRegistry,
  defineModule,
  type ModuleContext,
  type ModuleDefinition,
  type ModuleHealth,
  type ModuleMetadata,
  type ModuleRegistryOptions,
  type ModuleState,
  type RegisteredModuleInfo,
  type RegistryState,
} from "./module.js";
export {
  ServiceAccessDeniedError,
  ServiceContainer,
  createServiceToken,
  type ServiceToken,
} from "./service-container.js";
