import { Response } from "express";
import asyncHandler from "express-async-handler";

import { authOf } from "../middleware/authmiddleware";
import {
  addFavourite,
  listFavourites,
  removeFavourite,
  searchShops,
} from "../services/shop.directory.service";
import { AuthedRequest } from "../types/auth.types";
import ErrorResponse from "../utils/errorResponse";
import { parseLatLng } from "../utils/geo";

const shopId = (req: AuthedRequest): string => {
  const id = String(req.params.merchantId ?? "").trim();
  if (!id || id.length > 64) throw ErrorResponse.validation("A shop id is required");
  return id;
};

/**
 * @desc    Search shops by name or area; favourites first, then nearest
 * @route   GET /api/customers/shops?q=&lat=&lng=
 * @access  Customer
 */
export const findShops = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const q = typeof req.query.q === "string" ? req.query.q.slice(0, 80) : undefined;
  const data = await searchShops(authOf(req).id, { query: q, near: parseLatLng(req.query.lat, req.query.lng) });
  res.status(200).json({ success: true, data });
});

/**
 * @desc    The customer's favourite shops
 * @route   GET /api/customers/me/favourites
 * @access  Customer
 */
export const getFavourites = asyncHandler(async (req: AuthedRequest, res: Response) => {
  res.status(200).json({ success: true, data: await listFavourites(authOf(req).id) });
});

/**
 * @desc    Mark a shop as a favourite
 * @route   PUT /api/customers/me/favourites/:merchantId
 * @access  Customer
 */
export const favouriteShop = asyncHandler(async (req: AuthedRequest, res: Response) => {
  await addFavourite(authOf(req).id, shopId(req));
  res.status(200).json({ success: true, message: "Added to your favourite shops" });
});

/**
 * @desc    Remove a shop from the favourites
 * @route   DELETE /api/customers/me/favourites/:merchantId
 * @access  Customer
 */
export const unfavouriteShop = asyncHandler(async (req: AuthedRequest, res: Response) => {
  await removeFavourite(authOf(req).id, shopId(req));
  res.status(200).json({ success: true, message: "Removed from your favourite shops" });
});
