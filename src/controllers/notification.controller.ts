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
  kind: req.auth?.role === ROLES.ADMIN ? "admin" : "merchant",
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
 * @route   POST /api/notifications/token { token }
 * @access  Admin, Merchant
 */
export const enableOrderAlerts = asyncHandler(async (req: AuthedRequest, res: Response) => {
  await saveDeviceToken(ownerFor(req), readToken(req));
  res.status(200).json({ success: true, message: "Order alerts enabled" });
});

/**
 * @desc    Turn off order alerts for this device
 * @route   DELETE /api/notifications/token { token }
 * @access  Admin, Merchant
 */
export const disableOrderAlerts = asyncHandler(async (req: AuthedRequest, res: Response) => {
  await removeDeviceToken(ownerFor(req), readToken(req));
  res.status(200).json({ success: true, message: "Order alerts disabled" });
});
