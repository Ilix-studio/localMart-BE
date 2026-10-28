import { Schema, model } from "mongoose";

import { id, options } from "./shared/fields";
import { type Doc } from "./db";

/**
 * The shopper's cart, kept on the server so it follows them between devices
 * and checkout can price it from live data. One per customer, made on the
 * first add.
 */
export interface ICart {
  id: string;
  customerId: string;
  createdAt: Date;
  updatedAt: Date;
}

const CartSchema = new Schema<Doc<ICart>>(
  { _id: id, customerId: { type: String, required: true } },
  options,
);
CartSchema.index({ customerId: 1 }, { unique: true });

const Cart = model<Doc<ICart>>("Cart", CartSchema);

export default Cart;
