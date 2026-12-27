export const ERROR_CODES = [
  "UNAUTHORIZED",
  "VALIDATION_ERROR",
  "INVALID_ALLERGEN",
  "INVALID_CITY",
  "NOT_FOUND",
  "DIET_BLOCKED",
  "ALLERGEN_BLOCKED",
  "RESTAURANT_CLOSED",
  "OUTSIDE_OPEN_HOURS",
  "BUDGET_EXCEEDED",
  "DIFFERENT_RESTAURANT",
  "EMPTY_CART",
  "HIGH_VALUE_ACK_REQUIRED",
  "CONFIRMATION_REQUIRED",
  "CONFIRMATION_EXPIRED",
  "CONFIRMATION_USED",
  "CONFIRMATION_MISMATCH",
  "HUMAN_CONSENT_REQUIRED",
  "CANCEL_NOT_ALLOWED",
  "EMAIL_TAKEN",
  "INVALID_CREDENTIALS",
  "CONFLICT",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export class TwiggyError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    statusCode = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "TwiggyError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

