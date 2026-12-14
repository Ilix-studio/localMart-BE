import type { NextFunction, Request, RequestHandler, Response } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";

import { ERROR_CODES } from "../utils/errorResponse";
import { extractBearerToken, verifyToken } from "../utils/jwt";
import logger from "../utils/logger";

/*
 * Rate limits, sized to what each kind of caller really sends.
 *
 * - Credential routes (login, register, OTP, password reset) are limited per IP and strictly: they are
 *   what a brute-force attack hits.
 * - Everything else is limited per signed-in user, not per IP. The apps poll (a driver every 5 s while
 *   online, a shop every 20 s), and phones share a mobile carrier's IP, as do three apps on one developer
 *   machine, so one IP bucket blocked legitimate use.
 * - A call with no valid token still falls back to its IP, in a small bucket, so signed-out abuse is capped.
 * - The driver heartbeat has its own bucket and is left out of the general one.
 *
 * Every number comes from the environment (defaults below), so production can tune them without a deploy.
 */

const int = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
};

const WINDOW_MS = () => int("RATE_LIMIT_WINDOW_MS", 15 * 60 * 1000);

/** Who a request is from: "user:<id>" for a valid token, else "ip:<address>". */
const identityOf = (req: Request): { key: string; signedIn: boolean } => {
  const token = extractBearerToken(req.headers.authorization);
  if (token) {
    try {
      return { key: `user:${verifyToken(token).id}`, signedIn: true };
    } catch {
      // An invalid or expired token is just an anonymous caller here; the route's own auth rejects it.
    }
  }
  return { key: `ip:${ipKeyGenerator(req.ip ?? "unknown")}`, signedIn: false };
};

/** How often a repeat offender is logged, so a flood doesn't flood the log. */
const LOG_EVERY_MS = 60_000;
const lastLogged = new Map<string, number>();

const build = (name: string, max: () => number, keyOf: (req: Request) => string): RequestHandler =>
  rateLimit({
    windowMs: WINDOW_MS(),
    limit: max(),
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: keyOf,
    handler: (req: Request, res: Response) => {
      const key = keyOf(req);
      const now = Date.now();
      if (now - (lastLogged.get(`${name}:${key}`) ?? 0) > LOG_EVERY_MS) {
        lastLogged.set(`${name}:${key}`, now);
        // The key is an id or an address, never a token.
        logger.warn(`Rate limit hit: ${name}`, { limiter: name, key, method: req.method, path: req.originalUrl.split("?")[0] });
      }
      const resetAt = req.rateLimit?.resetTime?.getTime() ?? now + WINDOW_MS();
      const retryAfter = Math.max(1, Math.ceil((resetAt - now) / 1000));
      res
        .status(429)
        .set("Retry-After", String(retryAfter))
        .json({
          success: false,
          message: "Too many requests. Please wait a moment and try again.",
          code: ERROR_CODES.RATE_LIMITED,
          retryAfterSeconds: retryAfter,
        });
    },
  });

/** Login, sign-up, OTP and password reset: per IP, strict. */
const credentials = build("credentials", () => int("RATE_LIMIT_AUTH_MAX", 30), (req) => `ip:${ipKeyGenerator(req.ip ?? "unknown")}`);

/** Signed-in traffic: per user. A driver polling every 5 s is ~180 per 15 min; this leaves room for actions. */
const signedIn = build("signed-in", () => int("RATE_LIMIT_USER_MAX", 1200), (req) => identityOf(req).key);

/** Callers with no valid token on a non-credential route: per IP, small. */
const anonymous = build("anonymous", () => int("RATE_LIMIT_ANON_MAX", 60), (req) => identityOf(req).key);

/** The driver's presence ping (every 15-20 s): its own bucket, per driver. */
export const heartbeatLimiter: RequestHandler = build(
  "heartbeat",
  () => int("RATE_LIMIT_HEARTBEAT_MAX", 300),
  (req) => identityOf(req).key,
);

/** Routes that take a password, a code or a Firebase token to sign someone in. */
const CREDENTIAL_ROUTE = /^\/(login|register|auth(\/|$)|password(\/|$))/;
const HEARTBEAT_ROUTE = /^\/me\/heartbeat\/?$/;

/**
 * The limiter for an actor's routes (customers, merchants, drivers, farmers, orders): credential routes
 * per IP and strict, heartbeats in their own bucket, everything else per signed-in user.
 */
export const actorRateLimit: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
  if (CREDENTIAL_ROUTE.test(req.path)) return credentials(req, res, next);
  if (HEARTBEAT_ROUTE.test(req.path)) return next();
  return (identityOf(req).signedIn ? signedIn : anonymous)(req, res, next);
};

/** Admin sign-in and the other routes that stay on a plain per-IP budget. */
export const ipRateLimit: RequestHandler = build("ip", () => int("RATE_LIMIT_IP_MAX", 100), (req) => `ip:${ipKeyGenerator(req.ip ?? "unknown")}`);
