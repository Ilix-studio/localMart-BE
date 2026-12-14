import { Response } from "express";
import asyncHandler from "express-async-handler";

import Merchant from "../models/Merchant";
import { authOf } from "../middleware/authmiddleware";
import { AuthedRequest } from "../types/auth.types";
import ErrorResponse from "../utils/errorResponse";
import { inIndia, parseLatLng, toGeoPoint } from "../utils/geo";
import logger from "../utils/logger";

/**
 * @desc    Set a shop's location by hand (latitude and longitude)
 * @route   PUT /api/admin/merchants/:id/location   { lat, lng }
 * @access  Admin (CEO, Super-Admin, Manager)
 *
 * For a shop that can't take the photo or place a pin. The coordinates must be a real point in India. The
 * location is marked verified (an administrator vouches for it); the shop's approval is unchanged.
 */
export const setMerchantLocation = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const point = parseLatLng(req.body?.lat, req.body?.lng);
  if (!point) throw ErrorResponse.validation("lat and lng must be numbers in decimal degrees");
  if (!inIndia(point)) throw ErrorResponse.validation("That location is outside India");

  const updated = await Merchant.updateOne(
    { _id: String(req.params.id) },
    { $set: { location: toGeoPoint(point), locationAccuracyM: null, locationSource: "admin", locationVerified: true } },
  );
  if (updated.matchedCount === 0) throw ErrorResponse.notFound("Merchant not found");
  logger.info("Shop location set by an administrator", { event: "shop.location_set", merchantId: req.params.id, source: "admin", adminId: authOf(req).id });
  res.status(200).json({ success: true, message: "Shop location saved" });
});
