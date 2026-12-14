import { Schema, model } from "mongoose";

import { id, text, money, count, options } from "./shared/fields";
import { APPROVAL_STATUS, CATEGORY_SLUG_VALUES } from "../types/catalog.types";
import { type Doc } from "./db";

/**
 * One size of a product, e.g. "500g". Kept inside its product, in the order
 * the sizes were listed. `variantId` is stable within a product, not unique
 * across products.
 */
export interface ProductVariant {
  variantId: string;
  label: string;
  price: number;
  stockCount: number;
}

const ProductVariantSchema = new Schema<ProductVariant>(
  {
    variantId: { type: String, required: true },
    label: { type: String, required: true },
    price: { ...money, required: true },
    stockCount: { ...count, default: 0 },
  },
  { _id: false },
);

/**
 * The shared catalogue. A product is sold either as a fixed pack (`price`,
 * `stockCount`) or in sizes (`variants`), never both. Those prices and counts
 * are Local Mart's own (warehouse) offer; shops sell through a Listing.
 *
 * Prices are rupees with at most two decimals (the validators hold that);
 * totals are always summed in whole paise (utils/money.ts).
 */
export interface IProduct {
  id: string;
  /** Stable public id, e.g. "fresh-tomato". Safe to put in a URL. */
  productId: string;
  name: string;
  image: string;
  category: string;
  /** Matches a SubCategory.slug in the client's catalogue config. */
  subCategory: string;
  /** Fixed-pack price and stock — only when there are no variants. */
  price: number | null;
  stockCount: number | null;
  pack: string | null;
  origin: string | null;
  useFor: string | null;
  /** Rx items never go straight to the cart. */
  requiresPrescription: boolean;
  /**
   * The shop that proposed the product; null for the admin's own catalogue.
   * Not the seller: shops sell through a Listing.
   */
  merchantId: string | null;
  /**
   * pending | approved | rejected. A merchant's proposal stays hidden from
   * shoppers and other shops until an admin approves it.
   */
  approvalStatus: string;
  /** Why an admin rejected it, for the proposing merchant. */
  reviewNote: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  variants: ProductVariant[];
}

const ProductSchema = new Schema<Doc<IProduct>>(
  {
    _id: id,
    productId: { type: String, required: true },
    name: { type: String, required: true },
    image: { type: String, required: true },
    category: { type: String, required: true, enum: CATEGORY_SLUG_VALUES },
    subCategory: { type: String, required: true },
    price: { ...money, default: null },
    stockCount: { ...count, default: null },
    pack: text,
    origin: text,
    useFor: text,
    requiresPrescription: { type: Boolean, default: false },
    merchantId: text,
    approvalStatus: {
      type: String,
      enum: Object.values(APPROVAL_STATUS),
      default: APPROVAL_STATUS.APPROVED,
    },
    reviewNote: text,
    isActive: { type: Boolean, default: true },
    variants: { type: [ProductVariantSchema], default: [] },
  },
  options,
);
ProductSchema.index({ productId: 1 }, { unique: true });
// The category pages read by aisle, then by shelf, by name.
ProductSchema.index({ category: 1, subCategory: 1, isActive: 1, name: 1 });
ProductSchema.index({ isActive: 1, approvalStatus: 1, name: 1 });
ProductSchema.index({ merchantId: 1, createdAt: -1 });
ProductSchema.index({ approvalStatus: 1, createdAt: -1 });

const Product = model<Doc<IProduct>>("Product", ProductSchema);

export default Product;
