import { Response } from "express";
import asyncHandler from "express-async-handler";

import { authOf } from "../middleware/authmiddleware";
import * as cart from "../services/cart.service";
import { checkout as placeCheckout } from "../services/checkout.service";
import { AuthedRequest } from "../types/auth.types";
import { sendSuccess } from "../utils/apiResponse";
import { parseRequest } from "../utils/parseRequest";
import {
  addCartItemSchema,
  cartItemParams,
  checkoutSchema,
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
  sendSuccess(res, await cart.getCart(authOf(req).id));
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
  sendSuccess(res, updated, { message: "Added to cart" });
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
  sendSuccess(res, updated);
});

/**
 * @desc    Take a line out of the cart
 * @route   DELETE /api/cart/items/:itemId
 * @access  Customer
 */
export const removeCartItem = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { params } = parseRequest(req, { params: cartItemParams });
  const updated = await cart.removeItem(authOf(req).id, params.itemId);
  sendSuccess(res, updated, { message: "Removed from cart" });
});

/**
 * @desc    Empty the cart
 * @route   DELETE /api/cart
 * @access  Customer
 */
export const clearCart = asyncHandler(async (req: AuthedRequest, res: Response) => {
  sendSuccess(res, await cart.clearCart(authOf(req).id), { message: "Cart emptied" });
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
  sendSuccess(res, result, {
    status: replayed ? 200 : 201,
    message: replayed ? "Checkout already started" : "Checkout started",
  });
});
