import { z } from "zod";

import { APPROVAL_STATUS } from "../types/catalog.types";
import { MAX_PRODUCTS_PAGE, money, stockCount, variantKey } from "./catalog.validator";
import { optionalParam, pagination, text } from "./common.validator";

/** Most a stepper may move a count in one go. */
const MAX_STOCK_DELTA = 10_000;

/**
 * One size a shop sells, at its own price. The label is the catalogue's, so
 * it isn't sent. Its key is `id` on the wire (as GET returns it); `variantId`
 * is accepted too.
 */
const sizeSchema = z
  .object({
    id: variantKey.optional(),
    variantId: variantKey.optional(),
    price: money,
    stockCount: stockCount.default(0),
  })
  .transform(({ id, variantId, ...rest }) => ({ variantId: variantId ?? id ?? "", ...rest }))
  .refine((v) => v.variantId !== "", { message: "Each size needs an id", path: ["id"] })
  .array()
  .min(1)
  .max(20)
  .refine((sizes) => new Set(sizes.map((s) => s.variantId)).size === sizes.length, {
    message: "Send each size once",
  });

const offerFields = { price: money, stockCount, variants: sizeSchema };

const oneShape = (o: { price?: unknown; variants?: unknown }) =>
  o.price === undefined || o.variants === undefined;
const ONE_SHAPE = {
  message: "Send a price for a fixed pack, or variants for a product sold in sizes, not both",
};

/**
 * A shop starts selling a catalogue product: a price (and stock) for a fixed
 * pack, or a price and stock per size. Which one the product needs is checked
 * against it in the service.
 */
export const selectListingSchema = z
  .object(offerFields)
  .partial()
  .refine(oneShape, ONE_SHAPE)
  .refine((o) => o.price !== undefined || o.variants !== undefined, {
    message: "Send a price, or variants with a price for each size",
  });

/** Changes a listing. `variants` replaces the sizes the shop sells. */
export const updateListingSchema = z
  .object({ ...offerFields, isActive: z.boolean() })
  .partial()
  .refine(oneShape, ONE_SHAPE)
  .refine((o) => Object.keys(o).length > 0, { message: "Send at least one field to change" });

/** A relative stock change, from the stepper. */
export const adjustStockSchema = z.object({
  delta: z
    .number()
    .int()
    .min(-MAX_STOCK_DELTA)
    .max(MAX_STOCK_DELTA)
    .refine((d) => d !== 0, { message: "delta must not be 0" }),
  /** Required for a product sold in sizes, refused for one that is not. */
  variantId: variantKey.optional(),
});

export const proposalsQuery = z.object({
  status: optionalParam(z.enum(APPROVAL_STATUS)),
  ...pagination(MAX_PRODUCTS_PAGE),
});

/** An admin's decision on a merchant's proposal. A rejection says why. */
export const reviewProductSchema = z
  .object({
    status: z.enum([APPROVAL_STATUS.APPROVED, APPROVAL_STATUS.REJECTED]),
    note: text(500).optional(),
  })
  .refine((r) => r.status === APPROVAL_STATUS.APPROVED || r.note !== undefined, {
    message: "Say why it was rejected",
    path: ["note"],
  });

export type SelectListingInput = z.output<typeof selectListingSchema>;
export type UpdateListingInput = z.output<typeof updateListingSchema>;
export type AdjustStockInput = z.output<typeof adjustStockSchema>;
export type ProposalsQuery = z.output<typeof proposalsQuery>;
export type ReviewProductInput = z.output<typeof reviewProductSchema>;
