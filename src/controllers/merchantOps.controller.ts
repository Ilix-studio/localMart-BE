import { NextFunction, Request, Response } from "express";
import asyncHandler from "express-async-handler";

import { cloudinaryConfigured } from "../config/cloudinaryConfig";
import { deleteImage, uploadImageBuffer } from "../config/helperUpload";
import logger from "../utils/logger";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import { Doc, toRow } from "../models/db";
import Merchant, { type IMerchant } from "../models/Merchant";
import Order, { type IOrder } from "../models/Order";
import { findOrdersWithDetails, findOrderWithDetails, toOrderDto } from "../services/order.service";
import {
  isShopPhotoTime,
  SHOP_FIX_MAX_ACCURACY_M,
  SHOP_PHOTO_HOURS,
  toShopDto,
} from "../services/shop.service";
import { checkFix } from "../utils/geo";
import { AuthedRequest } from "../types/auth.types";
import {
  MERCHANT_TRANSITIONS,
  ORDER_STATUS,
  OrderStatus,
  UNPAID_STATUSES,
} from "../types/order.types";

/**
 * @desc    This shop's orders, newest first
 * @route   GET /api/merchants/me/orders
 * @access  Approved Merchant
 *
 * Only this merchant's orders: the filter is the token's id, never a query
 * parameter, so one shop can never read another's.
 */
export const listShopOrders = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const orders = await findOrdersWithDetails(
      // A checkout reaches the shop only once it is paid.
      { merchantId: String(req.auth?.id), status: { $nin: UNPAID_STATUSES } },
      { limit: 100 },
    );

    res.status(200).json({
      success: true,
      count: orders.length,
      data: orders.map(toOrderDto),
    });
  },
);

/**
 * @desc    Move an order along: accept or reject, then pack, then ready
 * @route   PATCH /api/merchants/me/orders/:id/status
 * @access  Approved Merchant
 *
 * The transition table is the merchant's whole authority. Picking up and
 * delivering belong to the driver, and the API refuses any other move.
 */
export const updateShopOrderStatus = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const next = req.body?.status as OrderStatus | undefined;
    const merchantId = String(req.auth?.id);
    const id = String(req.params.id);

    const order = await Order.findOne({ _id: id, merchantId }, { number: 1, status: 1 }).lean<
      Pick<Doc<IOrder>, "_id" | "number" | "status">
    >();
    if (!order) {
      throw ErrorResponse.notFound("Order not found");
    }

    const current = order.status as OrderStatus;
    if (!next || !MERCHANT_TRANSITIONS[current]?.includes(next)) {
      throw new ErrorResponse(
        `Cannot move an order from ${current} to ${next ?? "nothing"}`,
        409,
        ERROR_CODES.VALIDATION_FAILED,
      );
    }

    // Guarded on the status we just read, so two taps (or two devices) can't
    // both apply the same move.
    const moved = await Order.updateOne(
      { _id: id, merchantId, status: current },
      {
        $set: {
          status: next,
          ...(next === ORDER_STATUS.READY ? { readyAt: new Date() } : {}),
        },
      },
    );
    if (moved.matchedCount === 0) {
      throw new ErrorResponse(
        "This order was just updated. Refresh and try again.",
        409,
        ERROR_CODES.VALIDATION_FAILED,
      );
    }

    const updated = await findOrderWithDetails({ _id: id });
    if (!updated) {
      throw ErrorResponse.notFound("Order not found");
    }
    logger.info(`Order ${order.number}: ${current} -> ${next} (merchant ${merchantId})`);

    res.status(200).json({
      success: true,
      message: `Order ${next}`,
      data: toOrderDto(updated),
    });
  },
);

/**
 * @desc    The shop's name, area, whether it is taking orders, and its photo and location
 * @route   GET /api/merchants/me/shop
 * @access  Merchant
 */
export const getShop = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const m = await Merchant.findOne({ _id: String(req.auth?.id) }).lean<Doc<IMerchant>>();
  if (!m) {
    throw ErrorResponse.notFound("Merchant not found");
  }
  res.status(200).json({ success: true, data: toShopDto(toRow(m)) });
});

const hourLabel = (h: number): string => (h < 12 ? `${h} am` : h === 12 ? "12 pm" : `${h - 12} pm`);

/**
 * Refuses a shop photo outside its hours before the file is read, so a phone
 * doesn't send megabytes only to be told no. The server's clock decides, not
 * the phone's.
 */
export const requireShopPhotoHours = (_req: Request, _res: Response, next: NextFunction): void => {
  if (!isShopPhotoTime()) {
    throw ErrorResponse.invalidState(
      `Shop photos can be taken between ${hourLabel(SHOP_PHOTO_HOURS.from)} and ${hourLabel(SHOP_PHOTO_HOURS.to)}`,
    );
  }
  next();
};

/**
 * @desc    Save the shop photo and, with it, where the shop is
 * @route   POST /api/merchants/me/shop/photo (multipart: "photo", plus lat, lng, accuracy and mocked)
 * @access  Approved Merchant, 10:00 to 17:00 India time
 *
 * The app takes the photo in its own camera (there is no gallery picker) and
 * reads the phone's GPS at the shutter. The fix must be inside India, precise
 * to SHOP_FIX_MAX_ACCURACY_M and not from a mock-location app; it then
 * becomes the shop's location, where delivery trips start.
 */
export const saveShopPhoto = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const file = (req as AuthedRequest & { file?: Express.Multer.File }).file;
  if (!file) {
    throw ErrorResponse.validation("Attach the shop photo as a JPG, PNG or WebP under 5 MB");
  }
  const fix = checkFix(req.body ?? {}, SHOP_FIX_MAX_ACCURACY_M);
  if ("error" in fix) {
    throw ErrorResponse.validation(fix.error);
  }
  if (!cloudinaryConfigured()) {
    throw ErrorResponse.unavailable("Photo upload is not available right now");
  }

  const merchantId = String(req.auth?.id);
  const previous = await Merchant.findOne({ _id: merchantId }, { shopPhotoPublicId: 1 })
    .orFail()
    .lean<{ shopPhotoPublicId: string | null }>();
  const photo = await uploadImageBuffer(file.buffer, `local-mart/shop-photos/${merchantId}`);
  const m = await Merchant.findOneAndUpdate(
    { _id: merchantId },
    {
      $set: {
        location: fix.point,
        locationAccuracyM: fix.accuracyM,
        shopPhotoUrl: photo.url,
        shopPhotoPublicId: photo.publicId,
        shopPhotoTakenAt: new Date(),
      },
    },
    { returnDocument: "after" },
  )
    .orFail()
    .lean<Doc<IMerchant>>();

  if (previous.shopPhotoPublicId) {
    // The new photo is already saved: an old one left behind costs storage, not correctness.
    deleteImage(previous.shopPhotoPublicId).catch((error) =>
      logger.warn(`Old shop photo ${previous.shopPhotoPublicId} was not deleted: ${error}`),
    );
  }
  logger.info(`Shop photo and location saved for merchant ${merchantId} (±${Math.round(fix.accuracyM)} m)`);
  res.status(200).json({ success: true, data: toShopDto(toRow(m)) });
});

/**
 * @desc    Open or close the shop for new orders
 * @route   PATCH /api/merchants/me/shop
 * @access  Approved Merchant
 */
export const setShopOpen = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    if (typeof req.body?.isOpen !== "boolean") {
      throw ErrorResponse.validation("isOpen must be true or false");
    }
    const m = await Merchant.findOneAndUpdate(
      { _id: String(req.auth?.id) },
      { $set: { isOpen: req.body.isOpen } },
      { returnDocument: "after", projection: { isOpen: 1 } },
    )
      .orFail()
      .lean<{ isOpen: boolean }>();
    res.status(200).json({ success: true, data: { isOpen: m.isOpen } });
  },
);
