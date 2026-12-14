import { NextFunction, Response } from "express";
import asyncHandler from "express-async-handler";

import Admin from "../models/Admin";
import Customer from "../models/Customer";
import Driver from "../models/Driver";
import Farmer from "../models/Farmer";
import Merchant from "../models/Merchant";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import { extractBearerToken, verifyToken } from "../utils/jwt";
import {
  AuthedRequest,
  JwtPayload,
  PROFILE_STATUS,
  ROLES,
  Role,
  devSkipsApproval,
} from "../types/auth.types";

type ActiveFlag = { isActive: boolean };

/** Where to look a principal up, by the role stamped in its token. */
const FIND_ACTIVE_FLAG: Record<Role, (id: string) => Promise<ActiveFlag | null>> = {
  [ROLES.ADMIN]: (id) => Admin.findOne({ _id: id }, { isActive: 1 }).lean<ActiveFlag>(),
  [ROLES.CUSTOMER]: (id) => Customer.findOne({ _id: id }, { isActive: 1 }).lean<ActiveFlag>(),
  [ROLES.MERCHANT]: (id) => Merchant.findOne({ _id: id }, { isActive: 1 }).lean<ActiveFlag>(),
  [ROLES.DRIVER]: (id) => Driver.findOne({ _id: id }, { isActive: 1 }).lean<ActiveFlag>(),
  [ROLES.FARMER]: (id) => Farmer.findOne({ _id: id }, { isActive: 1 }).lean<ActiveFlag>(),
};

/**
 * Verifies the bearer token and confirms the principal still exists and is
 * active.
 *
 * The database round-trip is deliberate: a token stays valid until it
 * expires, so without it a deleted or disabled account would keep working for
 * the rest of the token's life.
 */
export const protect = asyncHandler(
  async (req: AuthedRequest, _res: Response, next: NextFunction) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      throw ErrorResponse.unauthorized("No token provided");
    }

    const payload: JwtPayload = verifyToken(token);

    const find = FIND_ACTIVE_FLAG[payload.role];
    if (!find) {
      throw ErrorResponse.unauthorized("Unknown role in token");
    }

    const principal = await find(payload.id);
    if (!principal) {
      throw ErrorResponse.unauthorized("Account no longer exists");
    }
    if (!principal.isActive) {
      throw new ErrorResponse(
        "This account has been disabled",
        403,
        ERROR_CODES.ACCOUNT_DISABLED,
      );
    }

    req.auth = payload;
    next();
  },
);

/**
 * The caller `protect` verified. For handlers behind `protect`: throws rather
 * than acting as nobody if a route forgot to mount it.
 */
export const authOf = (req: AuthedRequest): JwtPayload => {
  if (!req.auth) throw ErrorResponse.unauthorized();
  return req.auth;
};

/**
 * Restricts a route to the given roles. Always mount after `protect`.
 *
 * `authorize(ROLES.ADMIN)` — admins only
 * `authorize(ROLES.MERCHANT, ROLES.DRIVER)` — either partner kind
 */
export const authorize =
  (...roles: Role[]) =>
  (req: AuthedRequest, _res: Response, next: NextFunction): void => {
    if (!req.auth) {
      return next(ErrorResponse.unauthorized());
    }
    if (!roles.includes(req.auth.role)) {
      return next(
        ErrorResponse.forbidden(
          `This route is restricted to: ${roles.join(", ")}`,
        ),
      );
    }
    next();
  };

/**
 * Blocks a partner whose profile is still held.
 *
 * Sign-in deliberately stays open to held partners — they need to get in to
 * submit documents and watch their status — so the hold is enforced here, on
 * the routes that actually trade, rather than at the login gate.
 */
export const requireApprovedProfile = asyncHandler(
  async (req: AuthedRequest, _res: Response, next: NextFunction) => {
    if (!req.auth) {
      throw ErrorResponse.unauthorized();
    }

    // Only merchants and drivers have a status that holds them here.
    type Status = { profileStatus: string };
    const where = { _id: req.auth.id };
    const partner =
      req.auth.role === ROLES.MERCHANT
        ? await Merchant.findOne(where, { profileStatus: 1 }).lean<Status>()
        : req.auth.role === ROLES.DRIVER
          ? await Driver.findOne(where, { profileStatus: 1 }).lean<Status>()
          : null;

    if (req.auth.role !== ROLES.MERCHANT && req.auth.role !== ROLES.DRIVER) {
      throw ErrorResponse.forbidden("Not a partner account");
    }
    if (!partner) {
      throw ErrorResponse.unauthorized("Account no longer exists");
    }

    if (partner.profileStatus !== PROFILE_STATUS.APPROVED && !devSkipsApproval()) {
      throw ErrorResponse.onHold(
        `Your profile is ${partner.profileStatus}. Submit your documents and wait for approval before using this.`,
      );
    }

    next();
  },
);

/** Narrows an admin route to specific designations, e.g. Super-Admin only. */
export const requireDesignation =
  (...designations: string[]) =>
  (req: AuthedRequest, _res: Response, next: NextFunction): void => {
    if (!req.auth || req.auth.role !== ROLES.ADMIN) {
      return next(ErrorResponse.forbidden("Admins only"));
    }
    if (
      !req.auth.designation ||
      !designations.includes(req.auth.designation)
    ) {
      return next(
        ErrorResponse.forbidden(
          `Requires one of: ${designations.join(", ")}`,
        ),
      );
    }
    next();
  };
