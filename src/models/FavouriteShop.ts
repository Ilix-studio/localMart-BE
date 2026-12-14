import { Schema, model } from "mongoose";

import { createdOnly, id } from "./shared/fields";
import { type Doc } from "./db";

/** A shop a customer marked as a favourite. Their orders go to it first (cart.service). */
export interface IFavouriteShop {
  id: string;
  customerId: string;
  merchantId: string;
  createdAt: Date;
}

const FavouriteShopSchema = new Schema<Doc<IFavouriteShop>>(
  {
    _id: id,
    customerId: { type: String, required: true },
    merchantId: { type: String, required: true },
  },
  createdOnly,
);
// One mark per shop; the list reads newest first.
FavouriteShopSchema.index({ customerId: 1, merchantId: 1 }, { unique: true });
FavouriteShopSchema.index({ customerId: 1, createdAt: -1 });

const FavouriteShop = model<Doc<IFavouriteShop>>("FavouriteShop", FavouriteShopSchema);

export default FavouriteShop;
