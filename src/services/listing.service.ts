import { Db, Doc, toRow } from "../models/db";
import Listing, { type IListing, type ListingVariant } from "../models/Listing";
import Merchant from "../models/Merchant";
import Product, { type IProduct } from "../models/Product";
import {
  ApprovalStatus,
  CategorySlug,
  LOW_STOCK_THRESHOLD,
  toApprovalStatus,
} from "../types/catalog.types";
import {
  allowedCategories,
  canListCategory,
  knownMerchantTypes,
  MERCHANT_TYPES,
  type MerchantType,
} from "../types/merchant.types";
import { customCategorySlugs } from "./category.service";
import { PageMeta, pageMeta } from "../utils/apiResponse";
import ErrorResponse from "../utils/errorResponse";
import logger from "../utils/logger";
import type { ListProductsQuery } from "../validators/catalog.validator";
import type {
  AdjustStockInput,
  SelectListingInput,
  UpdateListingInput,
} from "../validators/listing.validator";
import { findActiveProduct, findProductPage, ProductDto, toProductDto } from "./product.service";

// ---- Queries ----

/** The business types a merchant registered with; undefined if no such merchant. */
const findBusinessTypes = async (merchantId: string): Promise<string[] | undefined> =>
  (
    await Merchant.findOne({ _id: merchantId }, { businessTypes: 1 }).lean<{
      businessTypes: string[];
    }>()
  )?.businessTypes;

/*
 * Listings: a shop selling a catalogue product at its own
 * price, from its own stock. One per shop and product. A product sold in
 * sizes is priced and stocked per size (the listing's `variants`, keyed by
 * the size's stable `variantId`); a fixed-pack one on the listing itself.
 */

/** A shop's listing with the catalogue product it sells. */
export type ListingWithProduct = IListing & { product: IProduct };

/** What a shop sets: a fixed-pack price and stock, or its sizes. */
export interface OfferColumns {
  price?: number | null;
  stockCount?: number | null;
  isActive?: boolean;
}

export type SizeColumns = ListingVariant;

/** Attaches each listing's catalogue product. A listing whose product is gone is dropped. */
const withListingProducts = async (listings: IListing[], db?: Db): Promise<ListingWithProduct[]> => {
  if (listings.length === 0) return [];
  const products = await Product.find(
    { _id: { $in: [...new Set(listings.map((l) => l.productRef))] } },
    null,
    { session: db },
  ).lean<Doc<IProduct>[]>();
  const byId = new Map(products.map((p) => [p._id, toRow(p)]));
  return listings.flatMap((l) => {
    const product = byId.get(l.productRef);
    return product ? [{ ...l, product }] : [];
  });
};

const withListingProduct = async (doc: Doc<IListing> | null, db?: Db) =>
  doc ? ((await withListingProducts([toRow(doc)], db))[0] ?? null) : null;

/** Every listing this shop has, on or off, by product name. */
const findMerchantListings = async (merchantId: string): Promise<ListingWithProduct[]> => {
  const listings = await withListingProducts(
    (await Listing.find({ merchantId }).lean<Doc<IListing>[]>()).map(toRow),
  );
  return listings.sort(
    (a, b) => a.product.name.localeCompare(b.product.name) || a.id.localeCompare(b.id),
  );
};

/** This shop's listing of a product, by the product's public id. */
const findMerchantListing = async (
  merchantId: string,
  productId: string,
): Promise<ListingWithProduct | null> => {
  const product = await Product.findOne({ productId }, { _id: 1 }).lean<{ _id: string }>();
  if (!product) return null;
  return withListingProduct(
    await Listing.findOne({ merchantId, productRef: product._id }).lean<Doc<IListing>>(),
  );
};

/** Which of these products the shop already lists (on or off). */
const findListedProductRefs = async (
  merchantId: string,
  productRefs: string[],
): Promise<Set<string>> =>
  new Set(await Listing.distinct("productRef", { merchantId, productRef: { $in: productRefs } }));

/** A shop starts selling a product. A second listing of it fails on the unique key (409). */
export const createListing = async (
  merchantId: string,
  productRef: string,
  offer: OfferColumns,
  sizes: SizeColumns[] = [],
  db?: Db,
): Promise<ListingWithProduct> => {
  const [doc] = await Listing.create([{ merchantId, productRef, ...offer, variants: sizes }], {
    session: db,
  });
  const listing = await withListingProduct(doc.toObject<Doc<IListing>>(), db);
  if (!listing) throw new Error(`Listing ${doc._id} has no product ${productRef}`);
  return listing;
};

/**
 * Changes a listing. Passing `sizes` replaces the sizes the shop sells; the
 * sizes live inside the listing, so that is one atomic write.
 */
const updateListing = async (
  id: string,
  offer: OfferColumns,
  sizes?: SizeColumns[],
): Promise<ListingWithProduct> => {
  const doc = await Listing.findOneAndUpdate(
    { _id: id },
    { $set: { ...offer, ...(sizes ? { variants: sizes } : {}) } },
    { returnDocument: "after" },
  )
    .orFail()
    .lean<Doc<IListing>>();
  const listing = await withListingProduct(doc);
  if (!listing) throw new Error(`Listing ${id} has no product`);
  return listing;
};

/** The shop stops selling the product. Its cart lines stay, marked unbuyable. */
const removeListing = async (id: string): Promise<void> => {
  await Listing.deleteOne({ _id: id });
};

/**
 * Where a shop's count lives: one size of its listing (`variantId`), or the
 * listing itself for a fixed-pack product.
 */
export interface ListingSlot {
  merchantId: string;
  productRef: string;
  variantId?: string;
}

/**
 * Adds or removes stock relative to what is there, in the database, flooring
 * at zero: two taps on a stepper, or a sale landing at the same moment, add
 * up rather than overwrite each other. One update pipeline, so the read and
 * the write can't be split by another writer.
 */
const adjustListingStock = async (
  listingId: string,
  variantId: string | undefined,
  delta: number,
): Promise<void> => {
  const floored = (current: unknown) => ({ $max: [0, { $add: [current, delta] }] });
  await Listing.updateOne(
    { _id: listingId },
    [
      {
        $set: variantId
          ? {
              variants: {
                $map: {
                  input: "$variants",
                  as: "v",
                  in: {
                    $cond: [
                      { $eq: ["$$v.variantId", variantId] },
                      { $mergeObjects: ["$$v", { stockCount: floored("$$v.stockCount") }] },
                      "$$v",
                    ],
                  },
                },
              },
              updatedAt: "$$NOW",
            }
          : { stockCount: floored({ $ifNull: ["$stockCount", 0] }), updatedAt: "$$NOW" },
      },
    ],
    { updatePipeline: true },
  );
};

/** Whether the catalogue still sells a product (an admin may have retired it). */
const isProductOnSale = async (productRef: string, db?: Db): Promise<boolean> =>
  (await Product.exists({ _id: productRef, isActive: true }).session(db ?? null)) !== null;

/**
 * Takes `quantity` off the shop's shelf, only if that many are there and both
 * the listing and the product are still on sale. The check and the decrement
 * are one atomic update, so two buyers can never both take the last one.
 * Returns false when it couldn't.
 */
export const takeListingStock = async (
  { merchantId, productRef, variantId }: ListingSlot,
  quantity: number,
  db?: Db,
): Promise<boolean> => {
  if (!(await isProductOnSale(productRef, db))) return false;
  const onSale = { merchantId, productRef, isActive: true };
  const { modifiedCount } = variantId
    ? await Listing.updateOne(
        { ...onSale, variants: { $elemMatch: { variantId, stockCount: { $gte: quantity } } } },
        { $inc: { "variants.$.stockCount": -quantity } },
        { session: db },
      )
    : await Listing.updateOne(
        { ...onSale, stockCount: { $gte: quantity } },
        { $inc: { stockCount: -quantity } },
        { session: db },
      );
  return modifiedCount === 1;
};

/**
 * Puts `quantity` back on the shop's shelf, addressed the way an order item
 * records it. A listing removed since then has no shelf to return to.
 */
export const returnListingStock = async (
  item: { merchantId: string; productId: string; variantId: string | null; quantity: number },
  db?: Db,
): Promise<void> => {
  const product = await Product.findOne({ productId: item.productId }, { _id: 1 }, { session: db }).lean<{
    _id: string;
  }>();
  if (!product) return;
  const listing = { merchantId: item.merchantId, productRef: product._id };
  if (item.variantId) {
    await Listing.updateOne(
      { ...listing, "variants.variantId": item.variantId },
      { $inc: { "variants.$.stockCount": item.quantity } },
      { session: db },
    );
    return;
  }
  await Listing.updateOne(
    { ...listing, stockCount: { $ne: null } },
    { $inc: { stockCount: item.quantity } },
    { session: db },
  );
};

/**
 * A merchant's side of the catalogue: browse what it holds, pick products to
 * sell, and set their own price and stock for each. Every function is scoped
 * by the merchant id from the token, so one shop can never touch another's
 * listing.
 */

/**
 * A shop's listing, in the product shape the merchant app already reads
 * (`id` is the product's public id), with the shop's own price and stock.
 */
export interface ListingDto {
  id: string;
  name: string;
  image: string;
  category: CategorySlug;
  subCategory: string;
  pack?: string;
  /** Fixed-pack price and stock. */
  price?: number;
  stockCount?: number;
  /** The sizes this shop sells. */
  variants?: { id: string; label: string; price: number; stockCount: number }[];
  /** Sizes the product comes in that this shop hasn't priced yet. */
  unpricedSizes?: { id: string; label: string }[];
  /** The shop's "listed" switch. */
  isActive: boolean;
  /** `pending` until an admin approves a product this shop proposed. */
  approvalStatus: ApprovalStatus;
  /** An admin retired the product: nobody can sell it. */
  isRetired: boolean;
  totalStock: number;
  isSoldOut: boolean;
  isLowStock: boolean;
  isAvailable: boolean;
}

export const toListingDto = (listing: ListingWithProduct): ListingDto => {
  const { product } = listing;
  const sized = product.variants.length > 0;
  const own = new Map(listing.variants.map((v) => [v.variantId, v]));
  const sizes = product.variants.flatMap((v) => {
    const mine = own.get(v.variantId);
    return mine
      ? [{ id: v.variantId, label: v.label, price: Number(mine.price), stockCount: mine.stockCount }]
      : [];
  });
  const unpriced = product.variants
    .filter((v) => !own.has(v.variantId))
    .map((v) => ({ id: v.variantId, label: v.label }));
  const total = sized
    ? sizes.reduce((sum, s) => sum + s.stockCount, 0)
    : (listing.stockCount ?? 0);

  return {
    id: product.productId,
    name: product.name,
    image: product.image,
    category: product.category as CategorySlug,
    subCategory: product.subCategory,
    ...(product.pack ? { pack: product.pack } : {}),
    ...(sized
      ? { variants: sizes, ...(unpriced.length ? { unpricedSizes: unpriced } : {}) }
      : {
          ...(listing.price === null ? {} : { price: Number(listing.price) }),
          stockCount: listing.stockCount ?? 0,
        }),
    isActive: listing.isActive,
    approvalStatus: toApprovalStatus(product.approvalStatus),
    isRetired: !product.isActive,
    totalStock: total,
    isSoldOut: total === 0,
    isLowStock: total > 0 && total <= LOW_STOCK_THRESHOLD,
    isAvailable: total > 0 && listing.isActive && product.isActive,
  };
};

/**
 * The aisles a shop may list in: those its business types allow, plus every
 * category the admin added when it is a general store (which sells across aisles).
 */
const shopCategories = async (types: MerchantType[]): Promise<string[]> => [
  ...allowedCategories(types),
  ...(types.includes(MERCHANT_TYPES.GENERAL_STORE) ? await customCategorySlugs() : []),
];

/**
 * A merchant sells only in the aisles its business types allow: a vegetable
 * vendor has no medicines, a restaurant has no shelves.
 */
export const assertMayList = async (merchantId: string, category: string): Promise<void> => {
  const types = knownMerchantTypes(await findBusinessTypes(merchantId));
  if (canListCategory(types, category)) return;

  const allowed = await shopCategories(types);
  if (allowed.includes(category)) return;
  throw ErrorResponse.forbidden(
    allowed.length
      ? `Your business types can list products in: ${allowed.join(", ")}`
      : "Your business types cannot list products",
  );
};

/** What a shop sends: a fixed-pack price and stock, or its sizes. */
export interface OfferInput {
  price?: number;
  stockCount?: number;
  variants?: SizeColumns[];
}

/**
 * Checks an offer has the product's shape, and turns it into columns: sizes
 * for a product sold in sizes (only ones it comes in), a price for a fixed
 * pack. On `create` the offer must be complete; on `update` it may change any
 * part of it.
 */
export const toOfferColumns = (
  product: { productId: string; variants: { variantId: string }[] },
  input: OfferInput,
  mode: "create" | "update",
): { offer: OfferColumns; sizes?: SizeColumns[] } => {
  if (product.variants.length > 0) {
    if (input.price !== undefined || input.stockCount !== undefined) {
      throw ErrorResponse.validation(
        `"${product.productId}" is sold in sizes: price and stock each size in variants`,
      );
    }
    if (input.variants === undefined) {
      if (mode === "create") {
        throw ErrorResponse.validation(`"${product.productId}" is sold in sizes: send variants`);
      }
      return { offer: {} };
    }
    const known = new Set(product.variants.map((v) => v.variantId));
    const unknown = input.variants.find((v) => !known.has(v.variantId));
    if (unknown) {
      throw ErrorResponse.validation(
        `"${unknown.variantId}" is not a size of "${product.productId}"`,
      );
    }
    return { offer: {}, sizes: input.variants };
  }

  if (input.variants !== undefined) {
    throw ErrorResponse.validation(
      `"${product.productId}" is not sold in sizes: send price and stockCount`,
    );
  }
  if (mode === "create" && input.price === undefined) {
    throw ErrorResponse.validation(`Set a price for "${product.productId}"`);
  }
  return {
    offer: {
      ...(input.price !== undefined ? { price: input.price } : {}),
      ...(input.stockCount !== undefined || mode === "create"
        ? { stockCount: input.stockCount ?? 0 }
        : {}),
    },
  };
};

// ---- Reads ----

export interface CataloguePage {
  products: (ProductDto & { listed: boolean })[];
  page: PageMeta;
}

/**
 * The catalogue a merchant may pick from: approved products in the aisles
 * its business types allow. `listed` marks the ones it already sells.
 */
export const browseCatalogue = async (
  merchantId: string,
  query: ListProductsQuery,
): Promise<CataloguePage> => {
  const { page, limit, ...filter } = query;
  const types = knownMerchantTypes(await findBusinessTypes(merchantId));
  const { rows, total } = await findProductPage(
    { ...filter, categoryIn: await shopCategories(types) },
    { page, limit },
  );
  const listed = await findListedProductRefs(
    merchantId,
    rows.map((p) => p.id),
  );
  return {
    products: rows.map((p) => ({ ...toProductDto(p), listed: listed.has(p.id) })),
    page: pageMeta(page, limit, total),
  };
};

/** Everything this shop sells, on or off, with its own price and stock. */
export const listMyStock = async (merchantId: string): Promise<ListingDto[]> =>
  (await findMerchantListings(merchantId)).map(toListingDto);

const findMine = async (merchantId: string, productId: string): Promise<ListingWithProduct> => {
  const listing = await findMerchantListing(merchantId, productId);
  if (!listing) throw ErrorResponse.notFound("You don't sell this product");
  return listing;
};

// ---- Writes ----

/** The shop starts selling a catalogue product at its own price and stock. */
export const selectProduct = async (
  merchantId: string,
  productId: string,
  input: SelectListingInput,
): Promise<ListingDto> => {
  const product = await findActiveProduct(productId);
  if (!product) throw ErrorResponse.notFound("Product not found");
  await assertMayList(merchantId, product.category);
  const { offer, sizes } = toOfferColumns(product, input, "create");

  if (await findMerchantListing(merchantId, productId)) {
    throw ErrorResponse.conflict("You already sell this product. Change it with PATCH.");
  }
  // A select racing this one past the check fails on the unique key, which
  // errorMiddleware answers as 409 too.
  const listing = await createListing(merchantId, product.id, offer, sizes);
  logger.info(`Merchant ${merchantId} listed ${productId}`);
  return toListingDto(listing);
};

/** Changes this shop's price, stock, sizes or listed switch for a product. */
export const updateMyListing = async (
  merchantId: string,
  productId: string,
  input: UpdateListingInput,
): Promise<ListingDto> => {
  const listing = await findMine(merchantId, productId);
  const { isActive, ...offerInput } = input;
  const { offer, sizes } = toOfferColumns(listing.product, offerInput, "update");

  const updated = await updateListing(
    listing.id,
    { ...offer, ...(isActive !== undefined ? { isActive } : {}) },
    sizes,
  );
  return toListingDto(updated);
};

/** Adds or removes stock on one size, or on a fixed pack, relative to what is there. */
export const adjustMyStock = async (
  merchantId: string,
  productId: string,
  { delta, variantId }: AdjustStockInput,
): Promise<ListingDto> => {
  const listing = await findMine(merchantId, productId);
  const sized = listing.product.variants.length > 0;

  if (sized && !variantId) {
    throw ErrorResponse.validation("This product is sold in sizes: pass a variantId");
  }
  if (!sized && variantId) {
    throw ErrorResponse.validation(`"${productId}" is not sold in sizes, drop variantId`);
  }
  if (variantId && !listing.variants.some((v) => v.variantId === variantId)) {
    throw ErrorResponse.validation(
      `You don't sell "${variantId}" of "${productId}": price that size first`,
    );
  }

  await adjustListingStock(listing.id, variantId, delta);
  return toListingDto(await findMine(merchantId, productId));
};

/** The shop stops selling the product. Shoppers' cart lines for it become unbuyable. */
export const removeMyListing = async (
  merchantId: string,
  productId: string,
): Promise<{ id: string; listed: false }> => {
  const listing = await findMine(merchantId, productId);
  await removeListing(listing.id);
  logger.info(`Merchant ${merchantId} stopped selling ${productId}`);
  return { id: productId, listed: false };
};
