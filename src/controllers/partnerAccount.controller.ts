import { Response } from "express";
import asyncHandler from "express-async-handler";

import { deleteDriverAccount, deleteMerchantAccount } from "../services/partnerAccount.service";
import { deleteFirebaseUser } from "../services/firebase.service";
import { AuthedRequest } from "../types/auth.types";
import logger from "../utils/logger";

/**
 * @desc    Delete the signed-in merchant's account
 * @route   DELETE /api/merchants/me
 * @access  Merchant
 *
 * 409 while an order is still in progress. Orders and payments stay, as for a customer.
 */
export const deleteMerchantProfile = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const merchantId = String(req.auth?.id);
  const firebaseUid = await deleteMerchantAccount(merchantId);
  if (firebaseUid) await deleteFirebaseUser(firebaseUid);

  logger.info(`Merchant account deleted: ${merchantId}`);
  res.status(200).json({ success: true, message: "Account deleted" });
});

/**
 * @desc    Delete the signed-in driver's account
 * @route   DELETE /api/drivers/me
 * @access  Driver
 *
 * 409 while a delivery is in progress.
 */
export const deleteDriverProfile = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const driverId = String(req.auth?.id);
  const firebaseUid = await deleteDriverAccount(driverId);
  if (firebaseUid) await deleteFirebaseUser(firebaseUid);

  logger.info(`Driver account deleted: ${driverId}`);
  res.status(200).json({ success: true, message: "Account deleted" });
});
