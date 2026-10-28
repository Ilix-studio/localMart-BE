import { Schema, model } from "mongoose";

import { id, money, count, options } from "./shared/fields";
import { type Doc } from "./db";

/** One size a shop sells, at its own price and stock, by the size's stable id. */
export interface ListingVariant {
  variantId: string;
  price: number;
  stockCount: number;
}

const ListingVariantSchema = new Schema<ListingVariant>(
  {
    variantId: { type: String, required: true },
    price: { ...money, required: true },
    stockCount: { ...count, default: 0 },
  },
  { _id: false },
);

/**
 * A shop selling a catalogue product at its own price, from its own stock.
 * Many shops may list one product; the shopper picks which one to buy from.
 */
export interface IListing {
  id: string;
  merchantId: string;
  /** The product's `_id`. */
  productRef: string;
  /** Fixed-pack price and stock, only when the product is not sold in sizes. */
  price: number | null;
  stockCount: number | null;
  /** The shop's "listed" switch: off hides this offer without losing it. */
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  variants: ListingVariant[];
}

const ListingSchema = new Schema<Doc<IListing>>(
  {
    _id: id,
    merchantId: { type: String, required: true },
    productRef: { type: String, required: true },
    price: { ...money, default: null },
    stockCount: { ...count, default: null },
    isActive: { type: Boolean, default: true },
    variants: { type: [ListingVariantSchema], default: [] },
  },
  options,
);
ListingSchema.index({ merchantId: 1, productRef: 1 }, { unique: true });
ListingSchema.index({ productRef: 1, isActive: 1 });

const Listing = model<Doc<IListing>>("Listing", ListingSchema);

export default Listing;
