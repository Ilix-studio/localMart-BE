import { Response } from "express";
import asyncHandler from "express-async-handler";

import {
  TokenOwner,
  removeDeviceToken,
  saveDeviceToken,
} from "../services/notification.service";
import { AuthedRequest, ROLES } from "../types/auth.types";
import ErrorResponse from "../utils/errorResponse";

const ownerFor = (req: AuthedRequest): TokenOwner => ({
  kind:
    req.auth?.role === ROLES.ADMIN
      ? "admin"
      : req.auth?.role === ROLES.DRIVER
        ? "driver"
        : req.auth?.role === ROLES.CUSTOMER
          ? "customer"
          : "merchant",
  id: req.auth!.id,
});

const readToken = (req: AuthedRequest): string => {
  const token = String(req.body?.token ?? "").trim();
  if (!token || token.length > 4096) {
    throw ErrorResponse.validation("A device token is required");
  }
  return token;
};

/**
 * @desc    Turn on order alerts for this device (its FCM token)
 * @route   POST /api/notifications/token { token, deviceId?, platform? }
 * @access  Admin, Merchant, Driver
 */
export const enableOrderAlerts = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const platform = ["android", "ios", "web"].includes(String(req.body?.platform)) ? String(req.body.platform) : undefined;
  const deviceId = typeof req.body?.deviceId === "string" && req.body.deviceId.length <= 128 ? req.body.deviceId : undefined;
  await saveDeviceToken(ownerFor(req), readToken(req), { deviceId, platform });
  res.status(200).json({ success: true, message: "Order alerts enabled" });
});

/**
 * @desc    Turn off alerts for this device (sign-out). Only the account the token is registered to can remove it,
 *          so one account can never switch off another's, or the next account's, device.
 * @route   DELETE /api/notifications/token { token }
 * @access  Admin, Merchant, Driver
 */
export const disableOrderAlerts = asyncHandler(async (req: AuthedRequest, res: Response) => {
  await removeDeviceToken(ownerFor(req), readToken(req));
  res.status(200).json({ success: true, message: "Order alerts disabled" });
});
