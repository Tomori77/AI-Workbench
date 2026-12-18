import { z } from "zod";

const isoDateStringSchema = z
  .string()
  .min(1)
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    message: "expiresAt must be an ISO-8601 date string",
  });

export const loginRequestSchema = z.object({
  password: z.string().min(1).max(1024),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const authSessionResponseSchema = z.object({
  authenticated: z.literal(true),
  expiresAt: isoDateStringSchema,
});
export type AuthSessionResponse = z.infer<typeof authSessionResponseSchema>;

export const logoutResponseSchema = z.object({
  authenticated: z.literal(false),
});
export type LogoutResponse = z.infer<typeof logoutResponseSchema>;
