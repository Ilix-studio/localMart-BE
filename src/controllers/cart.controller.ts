import { Response } from "express";
import asyncHandler from "express-async-handler";

import { authOf } from "../middleware/authmiddleware";
import * as cart from "../services/cart.service";
import { checkout as placeCheckout } from "../services/checkout.service";
import { AuthedRequest } from "../types/auth.types";
import { parseRequest } from "../utils/parseRequest";
import {
  addCartItemSchema,
  cartItemParams,
  checkoutSchema,
  syncCartSchema,
  updateCartItemSchema,
} from "../validators/cart.validator";
import { idempotencyHeaders } from "../validators/common.validator";

// Every route here is the signed-in customer's own cart: the customer comes
// from the token, never from the request.

/**
 * @desc    The cart, priced live, with any line that can't be bought flagged
 * @route   GET /api/cart
 * @access  Customer
 */
export const getCart = asyncHandler(async (req: AuthedRequest, res: Response) => {
  res.status(200).json({ success: true, data: await cart.getCart(authOf(req).id) });
});

/**
 * @desc    Replace the whole cart with these lines, all or nothing
 * @route   PUT /api/cart
 * @access  Customer
 * @body    { items: [{ productId, variantId?, sellerId?, addressId?, quantity? }] }
 *
 * Every line is checked before anything is written; one bad line changes nothing.
 */
export const syncCart = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { body } = parseRequest(req, { body: syncCartSchema });
  res.status(200).json({ success: true, message: "Cart updated", data: await cart.syncCart(authOf(req).id, body) });
});

/**
 * @desc    Add a product (and size) to the cart, or add to its line
 * @route   POST /api/cart/items
 * @access  Customer
 * @body    { productId, variantId?, quantity? }
 */
export const addCartItem = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { body } = parseRequest(req, { body: addCartItemSchema });
  const updated = await cart.addItem(authOf(req).id, body);
  res.status(200).json({ success: true, message: "Added to cart", data: updated });
});

/**
 * @desc    Change a line's quantity
 * @route   PATCH /api/cart/items/:itemId
 * @access  Customer
 * @body    { quantity }
 */
export const updateCartItem = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params, body } = parseRequest(req, {
    params: cartItemParams,
    body: updateCartItemSchema,
  });
  const updated = await cart.setItemQuantity(authOf(req).id, params.itemId, body.quantity);
  res.status(200).json({ success: true, data: updated });
});

/**
 * @desc    Take a line out of the cart
 * @route   DELETE /api/cart/items/:itemId
 * @access  Customer
 */
export const removeCartItem = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params } = parseRequest(req, { params: cartItemParams });
  const updated = await cart.removeItem(authOf(req).id, params.itemId);
  res.status(200).json({ success: true, message: "Removed from cart", data: updated });
});

/**
 * @desc    Empty the cart
 * @route   DELETE /api/cart
 * @access  Customer
 */
export const clearCart = asyncHandler(async (req: AuthedRequest, res: Response) => {
  res.status(200).json({
    success: true,
    message: "Cart emptied",
    data: await cart.clearCart(authOf(req).id),
  });
});

/**
 * @desc    Check out: orders awaiting payment, stock held, a Razorpay order to pay
 * @route   POST /api/cart/checkout
 * @access  Customer
 * @header  Idempotency-Key (recommended): a retry returns the same checkout
 * @body    { addressId }
 *
 * Open Razorpay Checkout with `data.payment.razorpay`, then send its success
 * callback to POST /api/payments/:paymentId/verify.
 */
export const checkout = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { headers, body } = parseRequest(req, {
    headers: idempotencyHeaders,
    body: checkoutSchema,
  });
  const { checkout: result, replayed } = await placeCheckout(
    authOf(req).id,
    body,
    headers["idempotency-key"],
  );
  res.status(replayed ? 200 : 201).json({
    success: true,
    message: replayed ? "Checkout already started" : "Checkout started",
    data: result,
  });
});
