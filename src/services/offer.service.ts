import type { Prisma } from "../generated/prisma/client";
import type { ProductWithVariants } from "../models/product.model";
import { LOCAL_MART_SELLER } from "../types/catalog.types";

/**
 * Who sells a product, at what price, from how much stock.
 *
 * A product has one offer per seller: Local Mart's own (the price and stock
 * on the product's rows, fed by the warehouse) and each live shop listing.
 * The cart, checkout and the product card all read offers through here, so
 * they agree on what can be bought from whom.
 */

/** Who sells an offer. A null `id` is Local Mart's own stock. */
export interface Seller {
  id: string | null;
  name: string;
  area?: string;
  isOpen: boolean;
}

/** A price and how many are in stock, for one size or a fixed pack. */
export interface Terms {
  price: Prisma.Decimal;
  stockCount: number;
}

export interface Offer {
  seller: Seller;
  /** A cart line's `sellerId`: the merchant's id, or "" for Local Mart. */
  sellerKey: string;
  /** Fixed-pack terms, when the product isn't sold in sizes and is priced. */
  fixed?: Terms;
  /** Terms per size, by `variantId`. Only sizes the product still has. */
  sizes: Map<string, Terms>;
}

type LiveListing = ProductWithVariants["listings"][number];

const LOCAL_MART: Seller = { id: null, name: LOCAL_MART_SELLER, isOpen: true };

const isSized = (product: ProductWithVariants): boolean => product.variants.length > 0;

/** Local Mart's own offer: the price and stock on the product's rows. */
export const localMartOffer = (product: ProductWithVariants): Offer => ({
  seller: LOCAL_MART,
  sellerKey: "",
  fixed:
    !isSized(product) && product.price !== null
      ? { price: product.price, stockCount: product.stockCount ?? 0 }
      : undefined,
  sizes: new Map(
    product.variants.map((v) => [v.variantId, { price: v.price, stockCount: v.stockCount }]),
  ),
});

const listingOffer = (product: ProductWithVariants, listing: LiveListing): Offer => {
  const sizeIds = new Set(product.variants.map((v) => v.variantId));
  return {
    seller: {
      id: listing.merchant.id,
      name: listing.merchant.shopName ?? listing.merchant.name,
      ...(listing.merchant.area ? { area: listing.merchant.area } : {}),
      isOpen: listing.merchant.isOpen,
    },
    sellerKey: listing.merchantId,
    fixed:
      !isSized(product) && listing.price !== null
        ? { price: listing.price, stockCount: listing.stockCount ?? 0 }
        : undefined,
    sizes: new Map(
      listing.variants
        .filter((v) => sizeIds.has(v.variantId))
        .map((v) => [v.variantId, { price: v.price, stockCount: v.stockCount }]),
    ),
  };
};

/** How many an offer has, across its sizes or as a fixed pack. */
export const offerStock = (offer: Offer): number =>
  offer.fixed
    ? offer.fixed.stockCount
    : [...offer.sizes.values()].reduce((sum, t) => sum + t.stockCount, 0);

/**
 * Everyone selling a product, Local Mart first, then shops oldest first.
 * Local Mart is included while it has stock, or while no shop sells the
 * product, so a catalogue with no stock anywhere yet still has a seller.
 */
export const offersOf = (product: ProductWithVariants): Offer[] => {
  const shops = product.listings.map((l) => listingOffer(product, l));
  const own = localMartOffer(product);
  return offerStock(own) > 0 || shops.length === 0 ? [own, ...shops] : shops;
};

/**
 * One seller's offer, by a cart line's `sellerId` ("" for Local Mart).
 * Undefined when that shop no longer sells the product.
 */
export const findOffer = (
  product: ProductWithVariants,
  sellerKey: string,
): Offer | undefined => {
  if (sellerKey === "") return localMartOffer(product);
  const listing = product.listings.find((l) => l.merchantId === sellerKey);
  return listing && listingOffer(product, listing);
};

/** An offer's terms for one size, or for the fixed pack when `variantId` is "". */
export const termsFor = (offer: Offer, variantId: string): Terms | undefined =>
  variantId ? offer.sizes.get(variantId) : offer.fixed;
