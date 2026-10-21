import prisma from "../config/prisma";
import type { Prisma } from "../generated/prisma/client";
import { Db, transaction } from "./db";

/**
 * Listing and ListingVariant (prisma/schema.prisma): a shop selling a
 * catalogue product at its own price, from its own stock. One per shop and
 * product. A product sold in sizes is priced and stocked per size
 * (ListingVariant, keyed by the size's stable `variantId`); a fixed-pack one
 * on the listing itself.
 */

/** A shop's listing with the catalogue product it sells. */
export const LISTING_INCLUDE = {
  variants: true,
  product: { include: { variants: { orderBy: { position: "asc" } } } },
} satisfies Prisma.ListingInclude;

export type ListingWithProduct = Prisma.ListingGetPayload<{ include: typeof LISTING_INCLUDE }>;

/** What a shop sets: a fixed-pack price and stock, or its sizes. */
export interface OfferColumns {
  price?: number | null;
  stockCount?: number | null;
  isActive?: boolean;
}

export interface SizeColumns {
  variantId: string;
  price: number;
  stockCount: number;
}

// ---- Reads ----

/** Every listing this shop has, on or off, by product name. */
export const findForMerchant = (
  merchantId: string,
  db: Db = prisma,
): Promise<ListingWithProduct[]> =>
  db.listing.findMany({
    where: { merchantId },
    orderBy: [{ product: { name: "asc" } }, { id: "asc" }],
    include: LISTING_INCLUDE,
  });

/** This shop's listing of a product, by the product's public id. */
export const findOne = (
  merchantId: string,
  productId: string,
  db: Db = prisma,
): Promise<ListingWithProduct | null> =>
  db.listing.findFirst({
    where: { merchantId, product: { productId } },
    include: LISTING_INCLUDE,
  });

/** Which of these products the shop already lists (on or off). */
export const findListedProductRefs = async (
  merchantId: string,
  productRefs: string[],
  db: Db = prisma,
): Promise<Set<string>> => {
  const rows = await db.listing.findMany({
    where: { merchantId, productRef: { in: productRefs } },
    select: { productRef: true },
  });
  return new Set(rows.map((r) => r.productRef));
};

// ---- Writes ----

/** A shop starts selling a product. A second listing of it fails with P2002. */
export const create = (
  merchantId: string,
  productRef: string,
  offer: OfferColumns,
  sizes: SizeColumns[] = [],
  db: Db = prisma,
): Promise<ListingWithProduct> =>
  db.listing.create({
    data: {
      merchantId,
      productRef,
      ...offer,
      ...(sizes.length ? { variants: { create: sizes } } : {}),
    },
    include: LISTING_INCLUDE,
  });

/**
 * Changes a listing. Passing `sizes` replaces the sizes the shop sells, in
 * one transaction, so a failure can't leave it with none.
 */
export const update = (
  id: string,
  offer: OfferColumns,
  sizes?: SizeColumns[],
): Promise<ListingWithProduct> =>
  transaction(async (tx) => {
    if (sizes) {
      await tx.listingVariant.deleteMany({ where: { listingId: id } });
    }
    return tx.listing.update({
      where: { id },
      data: { ...offer, ...(sizes ? { variants: { create: sizes } } : {}) },
      include: LISTING_INCLUDE,
    });
  });

/** The shop stops selling the product. Its cart lines stay, marked unbuyable. */
export const remove = async (id: string, db: Db = prisma): Promise<void> => {
  await db.listing.delete({ where: { id } });
};

// ---- Stock ----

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
 * up rather than overwrite each other.
 */
export const adjustStock = async (
  listingId: string,
  variantId: string | undefined,
  delta: number,
  db: Db = prisma,
): Promise<void> => {
  if (variantId) {
    await db.$executeRaw`UPDATE "ListingVariant" SET "stockCount" = GREATEST(0, "stockCount" + ${delta}) WHERE "listingId" = ${listingId} AND "variantId" = ${variantId}`;
    return;
  }
  await db.$executeRaw`UPDATE "Listing" SET "stockCount" = GREATEST(0, COALESCE("stockCount", 0) + ${delta}), "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = ${listingId}`;
};

/**
 * Takes `quantity` off the shop's shelf, only if that many are there and both
 * the listing and the product are still on sale. Guarded in SQL, so two
 * buyers can never both take the last one. Returns false when it couldn't.
 */
export const takeStock = async (
  { merchantId, productRef, variantId }: ListingSlot,
  quantity: number,
  db: Db = prisma,
): Promise<boolean> => {
  const onSale = { merchantId, productRef, isActive: true, product: { isActive: true } };
  const { count } = variantId
    ? await db.listingVariant.updateMany({
        where: { variantId, stockCount: { gte: quantity }, listing: onSale },
        data: { stockCount: { decrement: quantity } },
      })
    : await db.listing.updateMany({
        where: { ...onSale, stockCount: { gte: quantity } },
        data: { stockCount: { decrement: quantity } },
      });
  return count === 1;
};

/**
 * Puts `quantity` back on the shop's shelf, addressed the way an order item
 * records it. A listing removed since then has no shelf to return to.
 */
export const returnStock = async (
  item: { merchantId: string; productId: string; variantId: string | null; quantity: number },
  db: Db = prisma,
): Promise<void> => {
  const listing = { merchantId: item.merchantId, product: { productId: item.productId } };
  const increment = { stockCount: { increment: item.quantity } };
  if (item.variantId) {
    await db.listingVariant.updateMany({
      where: { variantId: item.variantId, listing },
      data: increment,
    });
    return;
  }
  await db.listing.updateMany({
    where: { ...listing, stockCount: { not: null } },
    data: increment,
  });
};
