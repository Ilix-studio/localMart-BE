import { Schema, model } from "mongoose";

import { id, text, money, count, options } from "./shared/fields";
import { type Doc } from "./db";

/**
 * Food is ordered from a kitchen, so the Food aisle lists restaurants rather
 * than products: a kitchen is open or it is not, it has no stock counts.
 */
export interface IRestaurant {
  id: string;
  restaurantId: string;
  name: string;
  image: string;
  cuisine: string;
  rating: number;
  ratingCount: number;
  /** Typical kitchen time in minutes, before delivery. */
  prepMinutes: number;
  priceForTwo: number;
  isOpen: boolean;
  signatureDishes: string[];
  merchantId: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const RestaurantSchema = new Schema<Doc<IRestaurant>>(
  {
    _id: id,
    restaurantId: { type: String, required: true },
    name: { type: String, required: true },
    image: { type: String, required: true },
    cuisine: { type: String, required: true },
    // Bounded so a bad write cannot render five-and-a-half stars.
    rating: { type: Number, required: true, min: 0, max: 5 },
    ratingCount: { ...count, default: 0 },
    prepMinutes: { ...count, required: true },
    priceForTwo: { ...money, required: true },
    isOpen: { type: Boolean, default: false },
    signatureDishes: { type: [String], default: [] },
    merchantId: text,
    isActive: { type: Boolean, default: true },
  },
  options,
);
RestaurantSchema.index({ restaurantId: 1 }, { unique: true });
RestaurantSchema.index({ merchantId: 1 });

const Restaurant = model<Doc<IRestaurant>>("Restaurant", RestaurantSchema);

export default Restaurant;
