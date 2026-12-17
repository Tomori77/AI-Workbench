import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AppError, isAppError, toErrorPayload } from "../src/errors.js";

describe("AppError", () => {
  it("derives the HTTP status from the error code", () => {
    const error = new AppError({ code: "NOT_FOUND", message: "missing" });
    expect(error.status).toBe(404);
    expect(error.code).toBe("NOT_FOUND");
    expect(error.message).toBe("missing");
    expect(isAppError(error)).toBe(true);
  });

  it("allows overriding the HTTP status", () => {
    const error = new AppError({ code: "VALIDATION_ERROR", message: "bad input", status: 422 });
    expect(error.status).toBe(422);
  });

  it("keeps details and cause", () => {
    const cause = new Error("root cause");
    const error = new AppError({
      code: "BAD_REQUEST",
      message: "bad request",
      details: { field: "name" },
      cause,
    });
    expect(error.details).toEqual({ field: "name" });
    expect(error.cause).toBe(cause);
  });
});

describe("toErrorPayload", () => {
  it("maps AppError to the unified error envelope", () => {
    const payload = toErrorPayload(
      new AppError({ code: "FORBIDDEN", message: "nope", details: { reason: "role" } }),
    );
    expect(payload.status).toBe(403);
    expect(payload.body).toEqual({
      error: { code: "FORBIDDEN", message: "nope", details: { reason: "role" } },
    });
  });

  it("maps ZodError to a validation error envelope", () => {
    const schema = z.object({ name: z.string().min(1) });
    const result = schema.safeParse({ name: "" });
    if (result.success) {
      throw new Error("expected validation to fail");
    }
    const payload = toErrorPayload(result.error);
    expect(payload.status).toBe(400);
    expect(payload.body.error.code).toBe("VALIDATION_ERROR");
    expect(payload.body.error.details).toEqual([expect.objectContaining({ path: "name" })]);
  });

  it("hides unknown errors behind a generic 500 envelope", () => {
    const payload = toErrorPayload(new Error("secret internal detail"));
    expect(payload.status).toBe(500);
    expect(payload.body.error.code).toBe("INTERNAL_ERROR");
    expect(payload.body.error.message).toBe("Internal server error");
    expect(JSON.stringify(payload.body)).not.toContain("secret internal detail");
  });
});
