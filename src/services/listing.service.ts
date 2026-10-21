import * as listingModel from "../models/listing.model";
import type { ListingWithProduct, OfferColumns, SizeColumns } from "../models/listing.model";
import * as merchantModel from "../models/merchant.model";
import * as productModel from "../models/product.model";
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
} from "../types/merchant.types";
import { PageMeta, pageMeta } from "../utils/apiResponse";
import ErrorResponse from "../utils/errorResponse";
import logger from "../utils/logger";
import type { ListProductsQuery } from "../validators/catalog.validator";
import type {
  AdjustStockInput,
  SelectListingInput,
  UpdateListingInput,
} from "../validators/listing.validator";
import { ProductDto, toProductDto } from "./product.service";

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
 * A merchant sells only in the aisles its business types allow: a vegetable
 * vendor has no medicines, a restaurant has no shelves.
 */
export const assertMayList = async (merchantId: string, category: string): Promise<void> => {
  const types = knownMerchantTypes(await merchantModel.findBusinessTypes(merchantId));
  if (canListCategory(types, category)) return;

  const allowed = allowedCategories(types);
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
  const types = knownMerchantTypes(await merchantModel.findBusinessTypes(merchantId));
  const { rows, total } = await productModel.findPage(
    { ...filter, categoryIn: allowedCategories(types) },
    { page, limit },
  );
  const listed = await listingModel.findListedProductRefs(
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
  (await listingModel.findForMerchant(merchantId)).map(toListingDto);

const findMine = async (merchantId: string, productId: string): Promise<ListingWithProduct> => {
  const listing = await listingModel.findOne(merchantId, productId);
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
  const product = await productModel.findActive(productId);
  if (!product) throw ErrorResponse.notFound("Product not found");
  await assertMayList(merchantId, product.category);
  const { offer, sizes } = toOfferColumns(product, input, "create");

  if (await listingModel.findOne(merchantId, productId)) {
    throw ErrorResponse.conflict("You already sell this product. Change it with PATCH.");
  }
  // A select racing this one past the check fails on the unique key, which
  // errorMiddleware answers as 409 too.
  const listing = await listingModel.create(merchantId, product.id, offer, sizes);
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

  const updated = await listingModel.update(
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

  await listingModel.adjustStock(listing.id, variantId, delta);
  return toListingDto(await findMine(merchantId, productId));
};

/** The shop stops selling the product. Shoppers' cart lines for it become unbuyable. */
export const removeMyListing = async (
  merchantId: string,
  productId: string,
): Promise<{ id: string; listed: false }> => {
  const listing = await findMine(merchantId, productId);
  await listingModel.remove(listing.id);
  logger.info(`Merchant ${merchantId} stopped selling ${productId}`);
  return { id: productId, listed: false };
};
