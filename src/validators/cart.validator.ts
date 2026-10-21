import { z } from "zod";

import { MAX_LINE_QUANTITY } from "../types/cart.types";
import { text } from "./common.validator";

const quantity = z.number().int().min(1).max(MAX_LINE_QUANTITY);

export const cartItemParams = z.object({ itemId: z.uuid() });

/** Adds to the line if it is already in the cart. */
export const addCartItemSchema = z.object({
  productId: text(80),
  /** Required for a product sold in sizes, refused for one that is not. */
  variantId: text(40).optional(),
  /**
   * Who to buy from: a seller's `sellerId` from GET /api/products/:productId,
   * null for Local Mart's own stock. Left out, it is the only seller that
   * has this in stock, and the shopper is asked to pick when several do.
   */
  sellerId: z.uuid().nullable().optional(),
  quantity: quantity.default(1),
});

/** Sets the line's quantity. Remove a line with DELETE, not quantity 0. */
export const updateCartItemSchema = z.object({ quantity });

export const checkoutSchema = z.object({ addressId: z.uuid() });

export type AddCartItemInput = z.output<typeof addCartItemSchema>;
export type UpdateCartItemInput = z.output<typeof updateCartItemSchema>;
export type CheckoutInput = z.output<typeof checkoutSchema>;
