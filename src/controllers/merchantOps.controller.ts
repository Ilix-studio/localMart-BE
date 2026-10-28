import { Response } from "express";
import asyncHandler from "express-async-handler";

import logger from "../utils/logger";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import { Doc } from "../models/db";
import Merchant, { type IMerchant } from "../models/Merchant";
import Order, { type IOrder } from "../models/Order";
import { findOrdersWithDetails, findOrderWithDetails, toOrderDto } from "../services/order.service";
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
 * @desc    The shop's name, area and whether it is taking orders
 * @route   GET /api/merchants/me/shop
 * @access  Merchant
 */
export const getShop = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const m = await Merchant.findOne({ _id: String(req.auth?.id) }).lean<Doc<IMerchant>>();
  if (!m) {
    throw ErrorResponse.notFound("Merchant not found");
  }
  res.status(200).json({
    success: true,
    data: {
      name: m.shopName ?? m.name,
      owner: m.name,
      area: m.area ?? undefined,
      isOpen: m.isOpen,
      profileStatus: m.profileStatus,
    },
  });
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
