import type { Usage } from "../shared/index.js";

export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfter?: number,
  ) {
    super(message);
  }

  get retryable(): boolean {
    return [408, 429, 502, 503, 504].includes(this.status);
  }
}

export const notFound = () => new AppError(404, "not_found", "Resource not found");
export const forbidden = () => new AppError(403, "forbidden", "Access denied");
export const invalid = (message: string) => new AppError(400, "invalid", message);
export const conflict = (message: string) => new AppError(409, "conflict", message);
export const authorization = (message: string) => new AppError(403, "authorization_required", message);
export const unsupported = (message: string) => new AppError(422, "unsupported", message);

/** Retain verified batch outcomes without turning a failed operation into success. */
export class ToolFailure extends AppError {
  constructor(
    error: AppError,
    readonly output: unknown,
  ) {
    super(error.status, error.code, error.message, error.retryAfter);
  }
}

export class ModelFailure extends AppError {
  constructor(
    error: AppError,
    readonly usage: Usage,
  ) {
    super(error.status, error.code, error.message, error.retryAfter);
  }
}

/** A durable pause, not a failed attempt. */
export class Suspension extends Error {
  constructor(
    readonly until: Date,
    readonly reason: "approval" | "waiting",
  ) {
    super(reason);
  }
}
