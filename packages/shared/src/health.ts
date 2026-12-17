import { z } from "zod";

export const healthStatusSchema = z.enum(["ok", "degraded"]);
export type HealthStatus = z.infer<typeof healthStatusSchema>;

export const healthCheckStatusSchema = z.enum(["ok", "unavailable"]);
export type HealthCheckStatus = z.infer<typeof healthCheckStatusSchema>;

export const moduleHealthStatusSchema = z.enum(["ok", "degraded"]);
export type ModuleHealthStatus = z.infer<typeof moduleHealthStatusSchema>;

export const healthResponseSchema = z.object({
  status: healthStatusSchema,
  service: z.literal("api"),
  version: z.string().min(1),
  timestamp: z
    .string()
    .min(1)
    .refine((value) => !Number.isNaN(Date.parse(value)), {
      message: "timestamp must be an ISO-8601 date string",
    }),
  uptimeSeconds: z.number().nonnegative(),
  checks: z.object({
    database: healthCheckStatusSchema,
    modules: z.record(z.string(), moduleHealthStatusSchema).optional(),
  }),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;
