import { merchantDisplayName } from "../utils/merchantName";
import { Response } from "express";
import asyncHandler from "express-async-handler";

import { transaction } from "../models/db";
import Customer from "../models/Customer";
import Merchant from "../models/Merchant";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import { toPaise, toRupees } from "../utils/money";
import { notifyNewOrder } from "../services/notification.service";
import { findCustomerAddress } from "../services/customer.service";
import { createOrders, findOrdersWithDetails, toOrderDto } from "../services/order.service";
import { findActiveProduct } from "../services/product.service";
import { DRIVER_PAYOUT_RUPEES } from "../types/order.types";
import { AuthedRequest } from "../types/auth.types";

interface OrderItemInput {
  productId?: unknown;
  variantId?: unknown;
  quantity?: unknown;
}

/**
 * @desc    Place an order from the current cart
 * @route   POST /api/orders
 * @access  Customer
 *
 * Only productId/variantId/quantity come from the client — name and price
 * are always resolved from the live Product, the same way
 * product.controller.ts never trusts a client-sent price. A tampered
 * request can pick what it buys, never what it pays.
 */
export const createOrder = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const { addressId, paymentMethod, items } = req.body as {
      addressId?: unknown;
      paymentMethod?: unknown;
      items?: OrderItemInput[];
    };

    if (paymentMethod !== "gpay" && paymentMethod !== "phonepe") {
      throw ErrorResponse.validation('paymentMethod must be "gpay" or "phonepe"');
    }

    if (!Array.isArray(items) || items.length === 0) {
      throw ErrorResponse.validation("items must be a non-empty array");
    }

    const customer = await Customer.findOne({ _id: String(req.auth?.id) }, { _id: 1 }).lean<{
      _id: string;
    }>();
    if (!customer) {
      throw ErrorResponse.notFound("Customer not found");
    }

    const address = await findCustomerAddress(customer._id, String(addressId));
    if (!address) {
      throw ErrorResponse.validation("That address doesn't belong to this account");
    }

    const resolvedItems: {
      productId: string;
      variantId: string | null;
      name: string;
      price: number;
      quantity: number;
      merchantId: string | null;
    }[] = [];

    for (const raw of items) {
      const productId = String(raw.productId ?? "").trim();
      const variantId = raw.variantId ? String(raw.variantId).trim() : undefined;
      const quantity = Number(raw.quantity);

      if (!productId || !Number.isFinite(quantity) || quantity < 1) {
        throw ErrorResponse.validation("Each item needs a productId and a quantity of at least 1");
      }

      // Active and approved: a merchant's proposal isn't for sale until an admin approves it.
      const product = await findActiveProduct(productId);
      if (!product) {
        throw ErrorResponse.validation(`Product "${productId}" is no longer available`);
      }

      const variant = variantId
        ? product.variants.find((v) => v.variantId === variantId)
        : undefined;

      if (variantId && !variant) {
        throw ErrorResponse.validation(`"${variantId}" is not a size of "${productId}"`);
      }

      const price = variant
        ? Number(variant.price)
        : product.price === null
          ? undefined
          : Number(product.price);
      if (price === undefined) {
        throw ErrorResponse.validation(`"${productId}" has no price to charge`);
      }

      resolvedItems.push({
        productId,
        variantId: variantId ?? null,
        name: variant ? `${product.name}, ${variant.label}` : product.name,
        price,
        quantity,
        merchantId: product.merchantId,
      });
    }

    // A closed shop can't take orders: refuse the whole checkout rather than
    // silently dropping its items from the cart.
    const merchantIds = [
      ...new Set(resolvedItems.flatMap((i) => (i.merchantId ? [i.merchantId] : []))),
    ];
    const closed = await Merchant.find(
      { _id: { $in: merchantIds }, isOpen: false },
      { name: 1, shopName: 1 },
    ).lean<{ name: string; shopName: string | null }[]>();
    if (closed.length > 0) {
      throw new ErrorResponse(
        `${closed.map((m) => merchantDisplayName(m)).join(", ")} is not taking orders right now`,
        409,
        ERROR_CODES.VALIDATION_FAILED,
      );
    }

    // One order per merchant, so each shop sees and fulfils only its own
    // items and a driver collects from one place. Items with no merchant
    // (unclaimed demo stock) share one order that only an admin sees.
    const groups = new Map<string | null, typeof resolvedItems>();
    for (const item of resolvedItems) {
      const key = item.merchantId ?? null;
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }

    // All the orders land together or not at all.
    const orders = await transaction((tx) =>
      createOrders(
        [...groups.entries()].map(([merchantId, lines]) => ({
          customerId: customer._id,
          merchantId,
          items: lines,
          addressLabel: address.label,
          addressLine1: address.line1,
          addressCity: address.city,
          addressState: address.state,
          addressPincode: address.pincode,
          addressLocation: address.location ?? null,
          paymentMethod,
          // Summed in paise, so the total never picks up float error.
          total: toRupees(lines.reduce((sum, l) => sum + toPaise(l.price) * l.quantity, 0)),
          driverPayout: DRIVER_PAYOUT_RUPEES,
        })),
        tx,
      ),
    );

    // After the response is decided: a push failure must never fail an order.
    for (const order of orders) void notifyNewOrder(order);

    // `data` stays the first order for clients written when a checkout was a
    // single order; `orders` is the full set.
    res.status(201).json({
      success: true,
      message: orders.length > 1 ? `${orders.length} orders placed` : "Order placed",
      data: toOrderDto(orders[0]),
      orders: orders.map(toOrderDto),
    });
  },
);

/**
 * @desc    The signed-in customer's orders, newest first
 * @route   GET /api/orders/mine
 * @access  Customer
 */
export const listMyOrders = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const orders = await findOrdersWithDetails(
      { customerId: String(req.auth?.id) },
      { limit: 50 },
    );

    res.status(200).json({
      success: true,
      count: orders.length,
      data: orders.map(toOrderDto),
    });
  },
);

/**
 * @desc    Recent orders, newest first
 * @route   GET /api/orders
 * @access  Admin
 */
export const listOrders = asyncHandler(
  async (_req: AuthedRequest, res: Response) => {
    const orders = await findOrdersWithDetails({}, { limit: 50 });

    res.status(200).json({
      success: true,
      count: orders.length,
      data: orders.map(toOrderDto),
    });
  },
);
