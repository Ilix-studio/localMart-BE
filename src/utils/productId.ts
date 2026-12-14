import { customAlphabet } from "nanoid";

/**
 * A new product's public id, e.g. "x8k2m9qa7d1c": 12 random lowercase
 * letters and digits (36^12, about 4.7e18 ids), so it fits the slug rule and
 * a URL as is. The unique key on Product.productId is the backstop.
 */
export const newProductId = customAlphabet("0123456789abcdefghijklmnopqrstuvwxyz", 12);
