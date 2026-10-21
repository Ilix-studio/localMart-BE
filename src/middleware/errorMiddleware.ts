import { Request, Response, NextFunction } from "express";
import { ZodError } from "zod";

import { CustomError } from "../types/error.types";
import logger from "../utils/logger";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";

/** What Express, body-parser and Prisma hang on their errors. */
type IncomingError = CustomError & { type?: string; status?: number };

const PRISMA_KNOWN = "PrismaClientKnownRequestError";

/**
 * Prisma codes that mean the database could not be reached or was saturated:
 * an outage, never the client's fault.
 */
const DB_UNAVAILABLE_CODES = new Set(["P1001", "P1002", "P1008", "P1017", "P2024"]);

const isPrismaCode = (err: IncomingError, code: string): boolean =>
  err.name === PRISMA_KNOWN && err.code === code;

/**
 * Maps the errors the app expects onto ErrorResponse: its own, validation,
 * body-parser and database errors. Returns undefined for anything else (a
 * bug, or an outage nobody planned for), which is answered as a generic 500.
 */
const toKnownError = (err: IncomingError): ErrorResponse | undefined => {
  if (err instanceof ErrorResponse) return err;

  if (err instanceof ZodError) {
    const issues = err.issues.map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    }));
    const [first] = issues;
    return ErrorResponse.validation(
      first ? `${first.path ? `${first.path}: ` : ""}${first.message}` : undefined,
      issues,
    );
  }

  if (err.type === "entity.parse.failed") {
    return ErrorResponse.validation("Request body is not valid JSON");
  }
  if (err.type === "entity.too.large") {
    return new ErrorResponse("Request body is too large", 413, ERROR_CODES.VALIDATION_FAILED);
  }

  if (
    err.name === "PrismaClientInitializationError" ||
    (err.name === PRISMA_KNOWN && DB_UNAVAILABLE_CODES.has(String(err.code)))
  ) {
    return ErrorResponse.unavailable("Service temporarily unavailable, try again shortly", err);
  }
  // A raw Prisma message names tables and columns; say it plainly instead.
  if (isPrismaCode(err, "P2002")) return ErrorResponse.conflict("That record already exists");
  if (isPrismaCode(err, "P2025")) return ErrorResponse.notFound();

  // Any other error that carries its own 4xx (body-parser's, mostly).
  const status = err.statusCode ?? err.status;
  if (status !== undefined && status >= 400 && status < 500) {
    return new ErrorResponse(err.message, status, ERROR_CODES.VALIDATION_FAILED);
  }
  return undefined;
};

const describeCause = (cause: unknown): string | undefined =>
  cause instanceof Error ? cause.message : cause === undefined ? undefined : String(cause);

/**
 * The one place errors are answered and logged.
 *
 * Every reply has the same shape: `{ success: false, message, code,
 * details?, requestId, stack }`. An unexpected error's message can name
 * internals (an env var, a driver message), so production replaces it with a
 * generic one and never sends a stack. 5xx are logged as errors with the
 * stack and cause, 4xx as warnings; neither logs headers or bodies.
 */
export const errorHandler = (
  raw: IncomingError,
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  // The reply is already on its way; only Express can end it now.
  if (res.headersSent) {
    return next(raw);
  }

  const isProduction = process.env.NODE_ENV === "production";
  const error =
    toKnownError(raw) ??
    new ErrorResponse(
      isProduction ? "Something went wrong" : raw.message,
      500,
      ERROR_CODES.INTERNAL,
    );
  const requestId: string | undefined = res.locals.requestId;

  const context = {
    requestId,
    method: req.method,
    // Without the query string: it is the client's, and may hold anything.
    path: req.originalUrl.split("?")[0],
    status: error.statusCode,
    code: error.code,
  };
  if (error.statusCode >= 500) {
    logger.error(raw.message, {
      ...context,
      stack: raw.stack,
      cause: describeCause(raw.cause),
    });
  } else {
    logger.warn(error.message, context);
  }

  res.status(error.statusCode).json({
    success: false,
    message: error.message,
    code: error.code,
    ...(error.details !== undefined ? { details: error.details } : {}),
    ...(requestId ? { requestId } : {}),
    stack: isProduction ? null : raw.stack,
  });
};

export const routeNotFound = (
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  // Handle favicon requests silently
  if (req.originalUrl === "/favicon.ico") {
    if (!res.headersSent) {
      res.status(204).end();
    }
    return;
  }

  // CRITICAL: Check if response has already been sent
  if (res.headersSent) {
    return next();
  }

  next(ErrorResponse.notFound(`Not Found - ${req.originalUrl.split("?")[0]}`));
};
