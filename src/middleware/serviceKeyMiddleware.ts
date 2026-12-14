import { createHash, timingSafeEqual } from "node:crypto";
import { NextFunction, Request, Response } from "express";

import ErrorResponse from "../utils/errorResponse";

/** Shorter keys are guessable; they are refused rather than trusted. */
const MIN_KEY_LENGTH = 32;

const digest = (value: string): Buffer =>
  createHash("sha256").update(value).digest();

/**
 * Authenticates the warehouse (WMS) by the shared key in `X-Service-Key`.
 *
 * A machine caller gets its own key rather than an admin's password, so it
 * can be rotated or revoked without touching a person's account, and it can
 * reach only the routes this guards.
 *
 * WMS_SYNC_KEY may list several keys, comma-separated: add the new key, move
 * the warehouse over, then remove the old one, with no window where neither
 * works. Each is compared in constant time on SHA-256 digests (equal lengths,
 * so timingSafeEqual applies and no length leaks), and every key is checked,
 * so the time taken doesn't say which one matched.
 *
 * Read per call, like JWT_SECRET. With no usable key the route is closed
 * (503), never open. The route also sits behind the API rate limiter.
 */
export const requireWmsKey = (
  req: Request,
  _res: Response,
  next: NextFunction,
): void => {
  const configured = (process.env.WMS_SYNC_KEY ?? "")
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);
  if (configured.length === 0) {
    return next(ErrorResponse.unavailable("Warehouse sync is not configured"));
  }

  const keys = configured.filter((key) => key.length >= MIN_KEY_LENGTH);
  if (keys.length === 0) {
    return next(
      ErrorResponse.unavailable(
        `Warehouse sync key is too short; use ${MIN_KEY_LENGTH} or more characters`,
      ),
    );
  }

  const given = req.get("x-service-key");
  const matched =
    given !== undefined &&
    keys.reduce((ok, key) => timingSafeEqual(digest(given), digest(key)) || ok, false);
  if (!matched) {
    return next(ErrorResponse.unauthorized("Invalid service key"));
  }
  next();
};
