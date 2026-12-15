import { z } from "zod";

import { optionalParam, pagination, text } from "./common.validator";

/** Most rows one list page or one stock sync may carry. */
export const MAX_PRODUCTS_PAGE = 100;
export const MAX_SYNC_ROWS = 500;

/** Rupees with at most two decimals, within the Decimal(10, 2) columns. */
export const money = z.number().min(0).max(99_999_999.99).multipleOf(0.01);
export const stockCount = z.number().int().min(0).max(1_000_000);
export const variantKey = text(40);

/** A category's slug; whether it exists is checked against the database. */
export const categorySlug = z
  .string()
  .trim()
  .toLowerCase()
  .max(60)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use lowercase letters, digits and dashes");

/** Public product ids go in URLs, so they are slugs: "fresh-tomato". */
const productSlug = z
  .string()
  .trim()
  .toLowerCase()
  .max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use lowercase letters, digits and dashes");

/**
 * One size of a product. The wire calls its key `id` (as GET returns it);
 * `variantId` is accepted too, as the stored name.
 */
const variantSchema = z
  .object({
    id: variantKey.optional(),
    variantId: variantKey.optional(),
    label: text(80),
    price: money,
    stockCount: stockCount.default(0),
  })
  .transform(({ id, variantId, ...rest }) => ({
    variantId: variantId ?? id ?? "",
    ...rest,
  }))
  .refine((v) => v.variantId !== "", {
    message: "Each variant needs an id",
    path: ["id"],
  });

/**
 * What a caller may set on a product. An allowlist: `productId` is fixed at
 * creation and the proposing merchant comes from the token, so neither is here.
 * Null clears an optional field, e.g. `price: null` when moving to sizes.
 *
 * Cross-field rules (sizes or a fixed price, never both; prescriptions only
 * for medicine) need the product as it will stand after the write, so the
 * service checks them with validateProduct.
 */
const productFields = {
  name: text(120),
  image: text(2048),
  category: categorySlug,
  subCategory: text(60),
  price: money.nullable(),
  stockCount: stockCount.nullable(),
  pack: text(60).nullable(),
  origin: text(80).nullable(),
  useFor: text(200).nullable(),
  requiresPrescription: z.boolean(),
  isActive: z.boolean(),
  variants: z.array(variantSchema).max(20),
};

/**
 * A product's public id in a URL. Slugs are what new products get; the
 * pattern is a little wider (capitals, underscores) so products made before
 * slugs were enforced stay reachable. Anything else is a malformed id.
 */
export const productParams = z.object({
  productId: z
    .string()
    .max(80)
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "Not a product id"),
});

export const createProductSchema = z
  .object(productFields)
  .partial()
  .required({ name: true, image: true, category: true, subCategory: true })
  .extend({
    /**
     * Usually left out: the server gives each new product a unique id
     * (src/utils/productId.ts). A script or the seeder may still choose one.
     */
    productId: productSlug.optional(),
  });

export const updateProductSchema = z
  .object(productFields)
  .partial()
  .refine((fields) => Object.keys(fields).length > 0, {
    message: "Send at least one field to change",
  });

export const listProductsQuery = z.object({
  category: optionalParam(categorySlug),
  subCategory: optionalParam(text(60)),
  search: optionalParam(text(100)),
  /** "true" lists only what can be bought now. Live mode always does. */
  inStock: optionalParam(z.enum(["true", "false"]).transform((v) => v === "true")),
  /**
   * "true" keeps sold-out products in the list even in live mode, for a shelf
   * that shows what is coming (still only active, approved products).
   */
  includeSoldOut: optionalParam(z.enum(["true", "false"]).transform((v) => v === "true")),
  ...pagination(MAX_PRODUCTS_PAGE),
});

/**
 * Absolute counts, not deltas: the sender reports what is on the shelf, so a
 * retried or duplicated batch lands on the same numbers.
 */
export const stockSyncSchema = z.object({
  items: z
    .array(
      z.object({
        productId: text(80),
        variantId: variantKey.optional(),
        stockCount,
      }),
    )
    .min(1)
    .max(MAX_SYNC_ROWS)
    // The same shelf twice in one batch is ambiguous (which count wins?), so
    // it is refused rather than resolved by order.
    .superRefine((items, ctx) => {
      const seen = new Map<string, number>();
      items.forEach((row, i) => {
        const key = `${row.productId}:${row.variantId ?? ""}`;
        const first = seen.get(key);
        if (first === undefined) {
          seen.set(key, i);
          return;
        }
        ctx.addIssue({
          code: "custom",
          path: [i],
          message: `Same product and size as items[${first}]; send each once`,
        });
      });
    }),
});

export type CreateProductInput = z.output<typeof createProductSchema>;
export type UpdateProductInput = z.output<typeof updateProductSchema>;
export type ListProductsQuery = z.output<typeof listProductsQuery>;
export type StockSyncInput = z.output<typeof stockSyncSchema>;
