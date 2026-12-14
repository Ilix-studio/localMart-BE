import { CustomError } from "../types/error.types";

/**
 * Stable, machine-readable error codes.
 *
 * Clients branch on these, never on message text — messages get reworded,
 * codes do not. errorMiddleware serialises `code` alongside the message.
 */
export const ERROR_CODES = {
  // Auth
  UNAUTHENTICATED: "UNAUTHENTICATED",
  INVALID_CREDENTIALS: "INVALID_CREDENTIALS",
  TOKEN_EXPIRED: "TOKEN_EXPIRED",
  TOKEN_INVALID: "TOKEN_INVALID",
  FORBIDDEN: "FORBIDDEN",
  ACCOUNT_DISABLED: "ACCOUNT_DISABLED",

  // Partner onboarding
  PROFILE_ON_HOLD: "PROFILE_ON_HOLD",

  // Resources
  NOT_FOUND: "NOT_FOUND",
  ALREADY_EXISTS: "ALREADY_EXISTS",
  VALIDATION_FAILED: "VALIDATION_FAILED",
  /** The record exists but is in the wrong state for this, e.g. an order already paid. */
  CONFLICT: "CONFLICT",

  // Cart and checkout
  OUT_OF_STOCK: "OUT_OF_STOCK",

  // Payments
  /** A payment callback or webhook whose signature does not match. */
  PAYMENT_INVALID: "PAYMENT_INVALID",

  // Delivery
  /** The delivery address has no pinned location, and the shop/driver routing needs one. */
  ADDRESS_NOT_PINNED: "ADDRESS_NOT_PINNED",

  // Refunds
  /** A refund that the payment's state or amount does not allow. */
  REFUND_NOT_ALLOWED: "REFUND_NOT_ALLOWED",

  // Abuse protection
  RATE_LIMITED: "RATE_LIMITED",

  // Upstream
  FIREBASE_UNAVAILABLE: "FIREBASE_UNAVAILABLE",
  /** A dependency (payment provider, warehouse key) is not configured or not reachable. */
  UNAVAILABLE: "UNAVAILABLE",
  INTERNAL: "INTERNAL",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/**
 * An error carrying an HTTP status and a stable code.
 *
 * Throw this from services and controllers; errorMiddleware is the only place
 * it gets serialised, and it reads both fields off the instance.
 */
export class ErrorResponse extends Error implements CustomError {
  public statusCode: number;
  public code: ErrorCode;
  /** Sent to the client as-is, e.g. per-field validation issues. */
  public details?: unknown;

  constructor(
    message: string,
    statusCode: number,
    code: ErrorCode,
    { details, cause }: { details?: unknown; cause?: unknown } = {},
  ) {
    super(message, { cause });
    this.name = "ErrorResponse";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Error.captureStackTrace?.(this, ErrorResponse);
  }

  static unauthorized(message = "Not authenticated") {
    return new ErrorResponse(message, 401, ERROR_CODES.UNAUTHENTICATED);
  }

  static invalidCredentials(message = "Invalid email or password") {
    return new ErrorResponse(message, 401, ERROR_CODES.INVALID_CREDENTIALS);
  }

  static forbidden(message = "Not allowed") {
    return new ErrorResponse(message, 403, ERROR_CODES.FORBIDDEN);
  }

  static notFound(message = "Not found") {
    return new ErrorResponse(message, 404, ERROR_CODES.NOT_FOUND);
  }

  static conflict(message = "Already exists") {
    return new ErrorResponse(message, 409, ERROR_CODES.ALREADY_EXISTS);
  }

  static validation(message = "Validation failed", details?: unknown) {
    return new ErrorResponse(message, 400, ERROR_CODES.VALIDATION_FAILED, {
      details,
    });
  }

  static invalidState(message: string, details?: unknown) {
    return new ErrorResponse(message, 409, ERROR_CODES.CONFLICT, { details });
  }

  static outOfStock(message: string) {
    return new ErrorResponse(message, 409, ERROR_CODES.OUT_OF_STOCK);
  }

  static unavailable(message: string, cause?: unknown) {
    return new ErrorResponse(message, 503, ERROR_CODES.UNAVAILABLE, { cause });
  }

  static onHold(message: string) {
    return new ErrorResponse(message, 403, ERROR_CODES.PROFILE_ON_HOLD);
  }
}

export default ErrorResponse;
