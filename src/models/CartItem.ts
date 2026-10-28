import { Schema, model } from "mongoose";

import { id, options } from "./shared/fields";
import { type Doc } from "./db";

/**
 * What the shopper picked, never a price: prices are read live each time the
 * cart is shown, and again at checkout.
 */
export interface ICartItem {
  id: string;
  cartId: string;
  /** The product's `_id`. */
  productRef: string;
  /**
   * The size's stable id (ProductVariant.variantId), or "" for a fixed-pack
   * product. Never null, so the unique key below holds for those lines too.
   */
  variantId: string;
  /**
   * Who it is bought from: the merchant whose listing this is, or "" for
   * Local Mart's own stock. A shop that stops selling leaves the line in
   * place, marked as not buyable.
   */
  sellerId: string;
  quantity: number;
  createdAt: Date;
  updatedAt: Date;
}

const CartItemSchema = new Schema<Doc<ICartItem>>(
  {
    _id: id,
    cartId: { type: String, required: true },
    productRef: { type: String, required: true },
    variantId: { type: String, default: "" },
    sellerId: { type: String, default: "" },
    quantity: { type: Number, required: true, min: 1 },
  },
  options,
);
CartItemSchema.index({ cartId: 1, productRef: 1, variantId: 1, sellerId: 1 }, { unique: true });
CartItemSchema.index({ productRef: 1 });

const CartItem = model<Doc<ICartItem>>("CartItem", CartItemSchema);

export default CartItem;
