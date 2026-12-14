import type { QueryFilter } from "mongoose";

import CartItem from "../models/CartItem";
import { Db, Doc, containing, toRow, transaction } from "../models/db";
import Listing, { type IListing } from "../models/Listing";
import Merchant, { type IMerchant } from "../models/Merchant";
import Product, { type IProduct, type ProductVariant } from "../models/Product";
import type { IRestaurant } from "../models/Restaurant";
import { PROFILE_STATUS } from "../types/auth.types";
import {
  APPROVAL_STATUS,
  ApprovalStatus,
  CATEGORY_SLUGS,
  CATEGORY_SLUG_VALUES,
  CategorySlug,
  LOW_STOCK_THRESHOLD,
} from "../types/catalog.types";
import { Offer, Terms, offerStock, offersOf } from "./offer.service";

// ---- Queries ----

/*
 * The shared catalogue. A product is sold either as a fixed pack (`price`, `stockCount` on the
 * product) or in sizes (its `variants`), never both. The price and stock on
 * the product are Local Mart's own (warehouse) offer; each shop sells
 * through its own Listing (listing.service.ts).
 */

/** A shop whose listings shoppers may buy from: active and approved. */
export const SELLING_MERCHANT = {
  isActive: true,
  profileStatus: PROFILE_STATUS.APPROVED,
} satisfies QueryFilter<Doc<IMerchant>>;

/** A shop's public details, as a product's sellers show them. */
interface ShopSummary {
  id: string;
  name: string;
  shopName: string | null;
  area: string | null;
  isOpen: boolean;
}

/** A live shop offer: switched on, by a shop that may sell, with the shop's details. */
type LiveListing = IListing & { merchant: ShopSummary };

/**
 * A product with its sizes (in the order they were listed) and every live
 * shop offer, oldest first.
 */
export type ProductWithVariants = IProduct & { listings: LiveListing[] };

/** A product's own fields. The owner is `merchantId`, unset for admin stock. */
type ProductColumns = Pick<IProduct, "productId" | "name" | "image" | "category" | "subCategory"> &
  Partial<
    Pick<
      IProduct,
      | "price"
      | "stockCount"
      | "pack"
      | "origin"
      | "useFor"
      | "requiresPrescription"
      | "merchantId"
      | "approvalStatus"
      | "reviewNote"
      | "isActive"
    >
  >;

/** A size's fields. Its place in the list it was sent in is its display order. */
type VariantColumns = ProductVariant;

/** What an update may change. Never the owner: that is set once, at creation. */
type ProductChanges = Partial<Omit<ProductColumns, "productId" | "merchantId">>;

/** Attaches each product's live shop offers, oldest first. */
export const withOffers = async (products: IProduct[], db?: Db): Promise<ProductWithVariants[]> => {
  if (products.length === 0) return [];

  const listings = (
    await Listing.find(
      { productRef: { $in: products.map((p) => p.id) }, isActive: true },
      null,
      { session: db },
    )
      .sort({ createdAt: 1, _id: 1 })
      .lean<Doc<IListing>[]>()
  ).map(toRow);

  const shops = listings.length
    ? await Merchant.find(
        { _id: { $in: [...new Set(listings.map((l) => l.merchantId))] }, ...SELLING_MERCHANT },
        { name: 1, shopName: 1, area: 1, isOpen: 1 },
        { session: db },
      ).lean<Doc<ShopSummary>[]>()
    : [];
  const shopById = new Map(shops.map((s) => [s._id, toRow(s)]));

  const offers = new Map<string, LiveListing[]>();
  for (const listing of listings) {
    const merchant = shopById.get(listing.merchantId);
    if (!merchant) continue;
    offers.set(listing.productRef, [...(offers.get(listing.productRef) ?? []), { ...listing, merchant }]);
  }
  return products.map((p) => ({ ...p, listings: offers.get(p.id) ?? [] }));
};

const withOffersOne = async (product: IProduct | null, db?: Db) =>
  product ? (await withOffers([product], db))[0] : null;

/** On sale: approved and not retired. */
const ON_SALE = {
  isActive: true,
  approvalStatus: APPROVAL_STATUS.APPROVED,
} satisfies QueryFilter<Doc<IProduct>>;

/**
 * The products some live shop has stock of, as a fixed pack or in any size:
 * the shop half of "in stock".
 */
const stockedByShops = async (db?: Db): Promise<string[]> => {
  const shops = await Merchant.distinct("_id", SELLING_MERCHANT).session(db ?? null);
  return Listing.distinct("productRef", {
    isActive: true,
    merchantId: { $in: shops },
    $or: [{ stockCount: { $gt: 0 } }, { "variants.stockCount": { $gt: 0 } }],
  }).session(db ?? null);
};

/**
 * Has stock to sell from someone: Local Mart (a fixed pack with a count, or
 * any size with one) or any live shop listing. The database twin of
 * `isSoldOut`, so a list can filter and paginate in the query rather than
 * after it.
 */
const inStockFilter = async (db?: Db): Promise<QueryFilter<Doc<IProduct>>> => ({
  $or: [
    { variants: { $size: 0 }, stockCount: { $gt: 0 } },
    { "variants.stockCount": { $gt: 0 } },
    { _id: { $in: await stockedByShops(db) } },
  ],
});

const readMany = async (
  filter: QueryFilter<Doc<IProduct>>,
  db?: Db,
): Promise<ProductWithVariants[]> =>
  withOffers((await Product.find(filter, null, { session: db }).lean<Doc<IProduct>[]>()).map(toRow), db);

const readOne = async (filter: QueryFilter<Doc<IProduct>>, db?: Db) => {
  const doc = await Product.findOne(filter, null, { session: db }).lean<Doc<IProduct>>();
  return withOffersOne(doc && toRow(doc), db);
};

interface ProductFilter {
  category?: CategorySlug;
  /** Only these aisles, e.g. the ones a merchant's business types allow. */
  categoryIn?: CategorySlug[];
  subCategory?: string;
  /** Case-insensitive substring match on the name. */
  search?: string;
  /** Only products with stock to sell. */
  inStock?: boolean;
}

/**
 * Products on sale matching the filter. Built from a fixed set of keys, never
 * by spreading the query string, so a caller can't reach other fields.
 */
const activeFilter = async (filter: ProductFilter, db?: Db): Promise<QueryFilter<Doc<IProduct>>> => {
  const where: QueryFilter<Doc<IProduct>> = { ...ON_SALE };

  if (filter.category && filter.categoryIn && !filter.categoryIn.includes(filter.category)) {
    where.category = { $in: [] };
  } else if (filter.category) {
    where.category = filter.category;
  } else if (filter.categoryIn) {
    where.category = { $in: filter.categoryIn };
  }
  if (filter.subCategory) where.subCategory = filter.subCategory;
  if (filter.search) where.name = containing(filter.search);
  if (filter.inStock) Object.assign(where, await inStockFilter(db));

  return where;
};

/** One page of products on sale, by name, and how many match in all. */
export const findProductPage = async (
  filter: ProductFilter,
  { page, limit }: { page: number; limit: number },
): Promise<{ rows: ProductWithVariants[]; total: number }> => {
  const where = await activeFilter(filter);
  const [total, docs] = await Promise.all([
    Product.countDocuments(where),
    Product.find(where)
      // The id breaks ties, so a page boundary never repeats or skips a product.
      .sort({ name: 1, _id: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean<Doc<IProduct>[]>(),
  ]);
  return { rows: await withOffers(docs.map(toRow)), total };
};

export const countActiveProducts = async (filter: Pick<ProductFilter, "inStock"> = {}): Promise<number> =>
  Product.countDocuments(await activeFilter(filter));

/** True if anyone (Local Mart or a shop) has stock of any product on sale. */
export const hasAnyStock = async (db?: Db): Promise<boolean> =>
  (await Product.exists({ ...ON_SALE, ...(await inStockFilter(db)) }).session(db ?? null)) !== null;

/** A product shoppers can see. Retired and unapproved ones are not found. */
export const findActiveProduct = (productId: string, db?: Db): Promise<ProductWithVariants | null> =>
  readOne({ productId, ...ON_SALE }, db);

/** Any product, retired, pending or not, for an admin or its proposer to edit. */
export const findAnyProduct = (productId: string, db?: Db): Promise<ProductWithVariants | null> =>
  readOne({ productId }, db);

/** Just enough to check who proposed a product and where it stands. */
export const findProductOwnership = async (
  productId: string,
  db?: Db,
): Promise<{
  id: string;
  name: string;
  merchantId: string | null;
  approvalStatus: string;
} | null> => {
  const doc = await Product.findOne(
    { productId },
    { name: 1, merchantId: 1, approvalStatus: 1 },
    { session: db },
  ).lean<Pick<Doc<IProduct>, "_id" | "name" | "merchantId" | "approvalStatus">>();
  return doc && toRow(doc);
};

/** A proposal with who proposed it. Its sizes and offers as ProductWithVariants. */
export type ProposalRow = ProductWithVariants & {
  merchant: Pick<ShopSummary, "id" | "name" | "shopName"> | null;
};

const withProposer = async (products: ProductWithVariants[], db?: Db): Promise<ProposalRow[]> => {
  const ids = [...new Set(products.flatMap((p) => (p.merchantId ? [p.merchantId] : [])))];
  const merchants = ids.length
    ? await Merchant.find({ _id: { $in: ids } }, { name: 1, shopName: 1 }, { session: db }).lean<
        Pick<Doc<IMerchant>, "_id" | "name" | "shopName">[]
      >()
    : [];
  const byId = new Map(merchants.map((m) => [m._id, toRow(m)]));
  return products.map((p) => ({ ...p, merchant: (p.merchantId && byId.get(p.merchantId)) || null }));
};

/**
 * Merchants' proposals, newest first: all of them for an admin's review
 * queue, or one merchant's own.
 */
export const findProposals = async (
  filter: { status?: ApprovalStatus; merchantId?: string },
  { page, limit }: { page: number; limit: number },
): Promise<{ rows: ProposalRow[]; total: number }> => {
  const where: QueryFilter<Doc<IProduct>> = {
    merchantId: filter.merchantId ?? { $ne: null },
    ...(filter.status ? { approvalStatus: filter.status } : {}),
  };
  const [total, docs] = await Promise.all([
    Product.countDocuments(where),
    Product.find(where)
      .sort({ createdAt: -1, _id: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean<Doc<IProduct>[]>(),
  ]);
  return { rows: await withProposer(await withOffers(docs.map(toRow))), total };
};

export const findProductsByIds = (productIds: string[], db?: Db): Promise<ProductWithVariants[]> =>
  readMany({ productId: { $in: productIds } }, db);

export const isProductIdTaken = async (productId: string): Promise<boolean> =>
  (await Product.exists({ productId })) !== null;

/** One product with who proposed it, whatever its review status. */
export const findProposal = async (productId: string, db?: Db): Promise<ProposalRow | null> => {
  const product = await readOne({ productId }, db);
  return product && (await withProposer([product], db))[0];
};

/** Creates a product with its sizes. A taken `productId` fails on the unique key (409). */
export const insertProduct = async (
  product: ProductColumns,
  variants: VariantColumns[] = [],
  db?: Db,
): Promise<ProductWithVariants> => {
  const [doc] = await Product.create([{ ...product, variants }], { session: db });
  return (await withOffers([toRow(doc.toObject<Doc<IProduct>>())], db))[0];
};

/**
 * Updates a product. Passing `variants` replaces its sizes, in one
 * transaction with the listings that follow them, so a failure can't leave
 * the product and its shops out of step.
 *
 * Shops' listings follow the new sizes: a size the product no longer has is
 * dropped from every listing, and a product moving into sizes loses the
 * shops' fixed-pack price and stock. A shop then prices the new sizes itself;
 * until it does, it simply doesn't sell them.
 */
export const saveProductChanges = (
  id: string,
  changes: ProductChanges,
  variants?: VariantColumns[],
): Promise<ProductWithVariants> =>
  transaction(async (tx) => {
    if (variants) {
      await Listing.updateMany(
        { productRef: id },
        {
          $pull: { variants: { variantId: { $nin: variants.map((v) => v.variantId) } } },
          ...(variants.length > 0 ? { $set: { price: null, stockCount: null } } : {}),
        },
        // Nothing here to validate, and Mongoose would check the $pull
        // condition as if it were a new size (and refuse it for having no id).
        { session: tx, runValidators: false },
      );
    }
    const doc = await Product.findOneAndUpdate(
      { _id: id },
      { $set: { ...changes, ...(variants ? { variants } : {}) } },
      { session: tx, returnDocument: "after" },
    )
      .orFail()
      .lean<Doc<IProduct>>();
    return (await withOffers([toRow(doc)], tx))[0];
  });

/** Hides a product from shoppers. The document stays, for carts and history. */
export const hideProduct = async (id: string): Promise<{ productId: string; isActive: boolean }> => {
  const doc = await Product.findOneAndUpdate(
    { _id: id },
    { $set: { isActive: false } },
    { returnDocument: "after", projection: { productId: 1, isActive: 1 } },
  )
    .orFail()
    .lean<Pick<Doc<IProduct>, "_id" | "productId" | "isActive">>();
  return { productId: doc.productId, isActive: doc.isActive };
};

/** Moves a proposal through review. False if it was no longer in `from`. */
export const setProductApproval = async (
  id: string,
  from: ApprovalStatus[],
  to: ApprovalStatus,
  reviewNote: string | null,
): Promise<boolean> => {
  const { matchedCount } = await Product.updateOne(
    { _id: id, approvalStatus: { $in: from } },
    { $set: { approvalStatus: to, reviewNote } },
  );
  return matchedCount === 1;
};

/**
 * Deletes a proposal outright, with the listings and cart lines that point at
 * it. Only for one still in `statuses`: an unapproved product was never sold,
 * so no order refers to it.
 */
export const removeUnapprovedProduct = (id: string, statuses: ApprovalStatus[]): Promise<boolean> =>
  transaction(async (tx) => {
    const { deletedCount } = await Product.deleteOne(
      { _id: id, approvalStatus: { $in: statuses } },
      { session: tx },
    );
    if (deletedCount !== 1) return false;
    await Listing.deleteMany({ productRef: id }, { session: tx });
    await CartItem.deleteMany({ productRef: id }, { session: tx });
    return true;
  });

/**
 * Where a count lives: one size of a product (`variantId`), or the product
 * itself when it is sold as a fixed pack. Addressed by stable keys: the
 * product's `_id` and the size's `variantId`.
 */
export interface StockSlot {
  productRef: string;
  variantId?: string;
}

/**
 * Sets a count. Returns false when the slot no longer exists in that shape,
 * e.g. the product gained or lost its sizes since it was read.
 */
export const setProductStock = async (
  { productRef, variantId }: StockSlot,
  stockCount: number,
  db?: Db,
): Promise<boolean> => {
  const { matchedCount } = variantId
    ? await Product.updateOne(
        { _id: productRef, "variants.variantId": variantId },
        { $set: { "variants.$.stockCount": stockCount } },
        { session: db },
      )
    : await Product.updateOne(
        { _id: productRef, variants: { $size: 0 } },
        { $set: { stockCount } },
        { session: db },
      );
  return matchedCount === 1;
};

/**
 * Takes `quantity` off the shelf, only if that many are there and the
 * product is still sold. The check and the decrement are one atomic update
 * (the filter holds `stockCount >= quantity`), so two buyers can never both
 * take the last one. Returns false when it couldn't.
 */
export const takeProductStock = async (
  { productRef, variantId }: StockSlot,
  quantity: number,
  db?: Db,
): Promise<boolean> => {
  const { modifiedCount } = variantId
    ? await Product.updateOne(
        {
          _id: productRef,
          isActive: true,
          variants: { $elemMatch: { variantId, stockCount: { $gte: quantity } } },
        },
        { $inc: { "variants.$.stockCount": -quantity } },
        { session: db },
      )
    : await Product.updateOne(
        { _id: productRef, isActive: true, stockCount: { $gte: quantity } },
        { $inc: { stockCount: -quantity } },
        { session: db },
      );
  return modifiedCount === 1;
};

/**
 * Puts `quantity` back on the shelf, addressed the way an order item
 * records it (the product's public id and the size's id).
 */
export const returnProductStock = async (
  item: { productId: string; variantId: string | null; quantity: number },
  db?: Db,
): Promise<void> => {
  if (item.variantId) {
    await Product.updateOne(
      { productId: item.productId, "variants.variantId": item.variantId },
      { $inc: { "variants.$.stockCount": item.quantity } },
      { session: db },
    );
    return;
  }
  await Product.updateOne(
    { productId: item.productId, stockCount: { $ne: null } },
    { $inc: { stockCount: item.quantity } },
    { session: db },
  );
};

// ---- Wire shapes and validation ----

export type RestaurantRow = IRestaurant;

/** One sellable size of a product sold by weight or count. */
export interface ProductVariantInput {
  /** Stable within a product, e.g. "500g", "whole". */
  variantId: string;
  /** What the shopper picks, e.g. "500 g, cut". */
  label: string;
  price: number;
  stockCount: number;
}

/** One seller's offer, as the shopper picks between them. */
export interface SellerDto {
  /** What POST /api/cart/items takes as `sellerId`. Null: Local Mart's own stock. */
  sellerId: string | null;
  name: string;
  area?: string;
  /** False while the shop isn't taking orders; its items can't be checked out. */
  isOpen: boolean;
  /** Fixed-pack price and stock. */
  price?: number;
  stockCount?: number;
  /** The sizes this seller sells, in the catalogue's order. */
  variants?: { id: string; label: string; price: number; stockCount: number }[];
  totalStock: number;
  /** Has stock and is taking orders. */
  isAvailable: boolean;
}

/**
 * Wire shape for a product.
 *
 * Deliberately mirrors the client's catalogue types, including `id` rather
 * than the row id and `variantId` flattened to `id`: the category pages
 * already read that shape from their mock data, so swapping them onto the API
 * is an import change rather than a rewrite. Database internals stay
 * server-side.
 *
 * Price and stock summarise every seller, for the product card: each price is
 * the lowest among sellers with stock (among all of them while none has any),
 * and each count is the sum. `sellers` has each one's own terms, for the
 * product page where the shopper picks who to buy from.
 */
export interface ProductDto {
  id: string;
  name: string;
  image: string;
  category: CategorySlug;
  subCategory: string;
  variants?: { id: string; label: string; price: number; stockCount: number }[];
  price?: number;
  stockCount?: number;
  pack?: string;
  origin?: string;
  useFor?: string;
  requiresPrescription?: boolean;
  /** False once an admin retires it. Public lists never include these. */
  isActive: boolean;
  /** Derived server-side so every client agrees on what sold out means. */
  totalStock: number;
  isSoldOut: boolean;
  isLowStock: boolean;
  /** Has stock to sell. The inverse of `isSoldOut`, named for the catalog filter. */
  isAvailable: boolean;
  sellers: SellerDto[];
}

/** The lowest price among `terms` with stock (or among all, when none has any), and their summed stock. */
const summarise = (
  terms: Terms[],
  fallback: number | null,
): { price?: number; stockCount: number } => {
  const stocked = terms.filter((t) => t.stockCount > 0);
  const lowest = (stocked.length > 0 ? stocked : terms).reduce<number | null>(
    (min, t) => (min === null || t.price < min ? t.price : min),
    null,
  ) ?? fallback;
  return {
    ...(lowest === null ? {} : { price: Number(lowest) }),
    stockCount: terms.reduce((sum, t) => sum + t.stockCount, 0),
  };
};

const toSellerDto = (product: ProductWithVariants, offer: Offer): SellerDto => {
  const stock = offerStock(offer);
  const terms =
    product.variants.length > 0
      ? {
          variants: product.variants.flatMap((v) => {
            const t = offer.sizes.get(v.variantId);
            return t
              ? [{ id: v.variantId, label: v.label, price: Number(t.price), stockCount: t.stockCount }]
              : [];
          }),
        }
      : offer.fixed
        ? { price: Number(offer.fixed.price), stockCount: offer.fixed.stockCount }
        : {};

  return {
    sellerId: offer.seller.id,
    name: offer.seller.name,
    ...(offer.seller.area ? { area: offer.seller.area } : {}),
    isOpen: offer.seller.isOpen,
    ...terms,
    totalStock: stock,
    isAvailable: stock > 0 && offer.seller.isOpen,
  };
};

export const toProductDto = (product: ProductWithVariants): ProductDto => {
  const offers = offersOf(product);
  const total = offers.reduce((sum, o) => sum + offerStock(o), 0);

  return {
    id: product.productId,
    name: product.name,
    image: product.image,
    category: product.category as CategorySlug,
    subCategory: product.subCategory,
    ...(product.variants.length > 0
      ? {
          variants: product.variants.map((v) => {
            const sizes = offers.flatMap((o) => {
              const t = o.sizes.get(v.variantId);
              return t ? [t] : [];
            });
            const { price, stockCount } = summarise(sizes, v.price);
            return { id: v.variantId, label: v.label, price: price ?? Number(v.price), stockCount };
          }),
        }
      : summarise(
          offers.flatMap((o) => (o.fixed ? [o.fixed] : [])),
          product.price,
        )),
    ...(product.pack ? { pack: product.pack } : {}),
    ...(product.origin ? { origin: product.origin } : {}),
    ...(product.useFor ? { useFor: product.useFor } : {}),
    ...(product.requiresPrescription ? { requiresPrescription: true } : {}),
    isActive: product.isActive,
    totalStock: total,
    isSoldOut: total === 0,
    isLowStock: total > 0 && total <= LOW_STOCK_THRESHOLD,
    isAvailable: total > 0,
    sellers: offers.map((o) => toSellerDto(product, o)),
  };
};

export interface RestaurantDto {
  id: string;
  name: string;
  image: string;
  cuisine: string;
  rating: number;
  ratingCount: number;
  prepMinutes: number;
  priceForTwo: number;
  isOpen: boolean;
  signatureDishes: string[];
}

export const toRestaurantDto = (r: RestaurantRow): RestaurantDto => ({
  id: r.restaurantId,
  name: r.name,
  image: r.image,
  cuisine: r.cuisine,
  rating: Number(r.rating),
  ratingCount: r.ratingCount,
  prepMinutes: r.prepMinutes,
  priceForTwo: Number(r.priceForTwo),
  isOpen: r.isOpen,
  signatureDishes: r.signatureDishes,
});

export const isCategorySlug = (value: unknown): value is CategorySlug =>
  typeof value === "string" &&
  CATEGORY_SLUG_VALUES.includes(value as CategorySlug);

/**
 * How the catalog treats stock.
 *
 * - `preview`: no stock has been connected yet (fresh seed). Every product is
 *   listed, and clients do not show a stock status.
 * - `live`: stock has been connected from the warehouse or a merchant. Only
 *   available products are listed, and clients show their stock status.
 *
 * `CATALOG_STOCK_MODE` forces one for a deployment; the default `auto` goes
 * live as soon as any product has stock.
 */
export type CatalogMode = "preview" | "live";

export const resolveCatalogMode = (
  anyStocked: boolean,
  override = process.env.CATALOG_STOCK_MODE,
): CatalogMode => {
  if (override === "preview" || override === "live") return override;
  return anyStocked ? "live" : "preview";
};

export const WRITABLE_RESTAURANT_FIELDS = [
  "name",
  "image",
  "cuisine",
  "rating",
  "ratingCount",
  "prepMinutes",
  "priceForTwo",
  "isOpen",
  "signatureDishes",
  "isActive",
] as const;

/** Strings are trimmed on the way in, as the old schema's `trim` did. */
const clean = (value: unknown): unknown =>
  typeof value === "string"
    ? value.trim()
    : Array.isArray(value)
      ? value.map(clean)
      : value;

const pick = (
  body: Record<string, unknown>,
  allowed: readonly string[],
): Record<string, unknown> => {
  const picked: Record<string, unknown> = {};
  for (const field of allowed) {
    if (body[field] !== undefined) picked[field] = clean(body[field]);
  }
  return picked;
};

export const pickRestaurantFields = (
  body: Record<string, unknown>,
): Record<string, unknown> => pick(body, WRITABLE_RESTAURANT_FIELDS);

/** A product as it would stand after a write, whether new or merged. */
export interface ProductCandidate {
  productId: string;
  name?: unknown;
  image?: unknown;
  category?: unknown;
  subCategory?: unknown;
  variants?: ProductVariantInput[];
  price?: unknown;
  stockCount?: unknown;
  requiresPrescription?: unknown;
}

const isBlank = (v: unknown): boolean =>
  typeof v !== "string" || v.trim() === "";

const isNonNegative = (v: unknown): boolean =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * Everything a product must satisfy before it is written: the field rules the
 * old Mongoose schema carried, plus the cross-field rules its pre-validate
 * hooks enforced. Returns the first problem, or undefined if it is fine.
 *
 * The non-negative checks and the category list also live in the Mongoose
 * schema (models/Product.ts), as a backstop for writes that skip this. The
 * cross-field rules (variants or a price, Rx only in medicine) are enforced
 * only here.
 */
export const validateProduct = (
  product: ProductCandidate,
): string | undefined => {
  const id = product.productId || "product";
  const variants = product.variants ?? [];
  const hasVariants = variants.length > 0;
  const hasFixedPrice = product.price !== undefined && product.price !== null;

  if (isBlank(product.name)) return "Please add a name";
  if (isBlank(product.image)) return "Please add an image";
  if (!isCategorySlug(product.category)) {
    return `category must be one of: ${CATEGORY_SLUG_VALUES.join(", ")}`;
  }
  if (isBlank(product.subCategory)) return "subCategory is required";

  if (hasVariants && hasFixedPrice) {
    return `A product has either variants or a fixed price, not both. Got both on "${id}".`;
  }
  if (!hasVariants && !hasFixedPrice) {
    return `"${id}" needs either variants, or a price with stockCount.`;
  }
  if (hasFixedPrice) {
    if (!isNonNegative(product.price)) return "price must be 0 or more";
    if (
      product.stockCount !== undefined &&
      product.stockCount !== null &&
      !(Number.isInteger(product.stockCount) && isNonNegative(product.stockCount))
    ) {
      return "stockCount must be a whole number, 0 or more";
    }
  }
  if (hasVariants) {
    for (const v of variants) {
      if (!v.variantId || !v.label) return "Each variant needs an id and a label";
      if (!isNonNegative(v.price)) return `Variant "${v.variantId}": price must be 0 or more`;
      if (!Number.isInteger(v.stockCount) || v.stockCount < 0) {
        return `Variant "${v.variantId}": stockCount must be a whole number, 0 or more`;
      }
    }
    const ids = variants.map((v) => v.variantId);
    if (new Set(ids).size !== ids.length) {
      return `Duplicate variantId on "${id}": ${ids.join(", ")}`;
    }
  }
  if (
    product.requiresPrescription &&
    product.category !== CATEGORY_SLUGS.MEDICINE
  ) {
    return "Only medicine products may require a prescription";
  }
  return undefined;
};

/** A restaurant as it would stand after a write. */
export interface RestaurantCandidate {
  restaurantId: string;
  name?: unknown;
  image?: unknown;
  cuisine?: unknown;
  rating?: unknown;
  ratingCount?: unknown;
  prepMinutes?: unknown;
  priceForTwo?: unknown;
}

export const validateRestaurant = (
  r: RestaurantCandidate,
): string | undefined => {
  if (isBlank(r.name)) return "Please add a name";
  if (isBlank(r.image)) return "Please add an image";
  if (isBlank(r.cuisine)) return "cuisine is required";
  // Bounded so a bad write cannot render five-and-a-half stars.
  if (!isNonNegative(r.rating) || (r.rating as number) > 5) {
    return "rating must be between 0 and 5";
  }
  if (r.ratingCount !== undefined && !(Number.isInteger(r.ratingCount) && isNonNegative(r.ratingCount))) {
    return "ratingCount must be a whole number, 0 or more";
  }
  if (!(Number.isInteger(r.prepMinutes) && isNonNegative(r.prepMinutes))) {
    return "prepMinutes must be a whole number, 0 or more";
  }
  if (!isNonNegative(r.priceForTwo)) return "priceForTwo must be 0 or more";
  return undefined;
};
