import prisma from "../config/prisma";
import type { Prisma } from "../generated/prisma/client";
import { PROFILE_STATUS } from "../types/auth.types";
import { APPROVAL_STATUS, ApprovalStatus, CategorySlug } from "../types/catalog.types";
import { Db, transaction } from "./db";

/**
 * Product and ProductVariant (prisma/schema.prisma): the shared catalogue.
 *
 * A product is sold either as a fixed pack (`price`, `stockCount` on the
 * product) or in sizes (one ProductVariant row per size), never both. The
 * price and stock on these rows are Local Mart's own (warehouse) offer; each
 * shop sells through its own Listing (listing.model.ts).
 */

/** A shop whose listings shoppers may buy from: active and approved. */
export const SELLING_MERCHANT = {
  isActive: true,
  profileStatus: PROFILE_STATUS.APPROVED,
} satisfies Prisma.MerchantWhereInput;

/** A listing shoppers can see: switched on, by a shop that may sell. */
export const LIVE_LISTING = {
  isActive: true,
  merchant: SELLING_MERCHANT,
} satisfies Prisma.ListingWhereInput;

/**
 * Sizes in the order they were listed, and every live shop offer with the
 * shop's public details, oldest first.
 */
export const PRODUCT_INCLUDE = {
  variants: { orderBy: { position: "asc" } },
  listings: {
    where: LIVE_LISTING,
    orderBy: { createdAt: "asc" },
    include: {
      variants: true,
      merchant: { select: { id: true, name: true, shopName: true, area: true, isOpen: true } },
    },
  },
} satisfies Prisma.ProductInclude;

export type ProductWithVariants = Prisma.ProductGetPayload<{
  include: typeof PRODUCT_INCLUDE;
}>;

/** A product's own columns. The owner is `merchantId`, unset for admin stock. */
export type ProductColumns = Prisma.ProductCreateManyInput;

/** A size's columns. Its position is its place in the list it was sent in. */
export type VariantColumns = Omit<Prisma.ProductVariantCreateManyProductInput, "position">;

/** What an update may change. Never the owner: that is set once, at creation. */
export type ProductChanges = Prisma.ProductUpdateManyMutationInput;

/** Nested-create input for a product's sizes, in the order given. */
export const variantRows = (variants: VariantColumns[]) =>
  variants.map((v, position) => ({ ...v, position }));

/** A shop offer with stock, as a fixed pack or in any size. */
const STOCKED_LISTING = {
  ...LIVE_LISTING,
  OR: [{ stockCount: { gt: 0 } }, { variants: { some: { stockCount: { gt: 0 } } } }],
} satisfies Prisma.ListingWhereInput;

/**
 * Has stock to sell from someone: Local Mart (a fixed pack with a count, or
 * any size with one) or any live shop listing. The SQL twin of `isSoldOut`,
 * so a list can filter and paginate in the database rather than after the
 * query.
 */
export const IN_STOCK_WHERE = {
  OR: [
    { variants: { none: {} }, stockCount: { gt: 0 } },
    { variants: { some: { stockCount: { gt: 0 } } } },
    { listings: { some: STOCKED_LISTING } },
  ],
} satisfies Prisma.ProductWhereInput;

/** On sale: approved and not retired. */
const ON_SALE = {
  isActive: true,
  approvalStatus: APPROVAL_STATUS.APPROVED,
} satisfies Prisma.ProductWhereInput;

// ---- Reads ----

export interface ProductFilter {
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
 * by spreading the query string, so a caller can't reach other columns.
 */
const activeWhere = (filter: ProductFilter): Prisma.ProductWhereInput => {
  const where: Prisma.ProductWhereInput = { ...ON_SALE };

  if (filter.category && filter.categoryIn && !filter.categoryIn.includes(filter.category)) {
    where.category = { in: [] };
  } else if (filter.category) {
    where.category = filter.category;
  } else if (filter.categoryIn) {
    where.category = { in: filter.categoryIn };
  }
  if (filter.subCategory) where.subCategory = filter.subCategory;
  if (filter.search) where.name = { contains: filter.search, mode: "insensitive" };
  if (filter.inStock) Object.assign(where, IN_STOCK_WHERE);

  return where;
};

/** One page of products on sale, by name, and how many match in all. */
export const findPage = async (
  filter: ProductFilter,
  { page, limit }: { page: number; limit: number },
  db: Db = prisma,
): Promise<{ rows: ProductWithVariants[]; total: number }> => {
  const where = activeWhere(filter);
  const [total, rows] = await Promise.all([
    db.product.count({ where }),
    db.product.findMany({
      where,
      // The id breaks ties, so a page boundary never repeats or skips a row.
      orderBy: [{ name: "asc" }, { id: "asc" }],
      skip: (page - 1) * limit,
      take: limit,
      include: PRODUCT_INCLUDE,
    }),
  ]);
  return { rows, total };
};

export const countActive = (
  filter: Pick<ProductFilter, "inStock"> = {},
  db: Db = prisma,
): Promise<number> => db.product.count({ where: activeWhere(filter) });

/** True if anyone (Local Mart or a shop) has stock of any product on sale. */
export const hasAnyStock = async (db: Db = prisma): Promise<boolean> =>
  (await db.product.findFirst({
    where: { ...ON_SALE, ...IN_STOCK_WHERE },
    select: { id: true },
  })) !== null;

/** A product shoppers can see. Retired and unapproved ones are not found. */
export const findActive = (
  productId: string,
  db: Db = prisma,
): Promise<ProductWithVariants | null> =>
  db.product.findFirst({
    where: { productId, ...ON_SALE },
    include: PRODUCT_INCLUDE,
  });

/** Any product, retired, pending or not, for an admin or its proposer to edit. */
export const findByProductId = (
  productId: string,
  db: Db = prisma,
): Promise<ProductWithVariants | null> =>
  db.product.findUnique({ where: { productId }, include: PRODUCT_INCLUDE });

/** Just enough to check who proposed a product and where it stands. */
export const findOwnership = (
  productId: string,
  db: Db = prisma,
): Promise<{
  id: string;
  name: string;
  merchantId: string | null;
  approvalStatus: string;
} | null> =>
  db.product.findUnique({
    where: { productId },
    select: { id: true, name: true, merchantId: true, approvalStatus: true },
  });

/**
 * Merchants' proposals, newest first: all of them for an admin's review
 * queue, or one merchant's own.
 */
export const findProposals = async (
  filter: { status?: ApprovalStatus; merchantId?: string },
  { page, limit }: { page: number; limit: number },
  db: Db = prisma,
): Promise<{ rows: ProposalRow[]; total: number }> => {
  const where: Prisma.ProductWhereInput = {
    merchantId: filter.merchantId ?? { not: null },
    ...(filter.status ? { approvalStatus: filter.status } : {}),
  };
  const [total, rows] = await Promise.all([
    db.product.count({ where }),
    db.product.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip: (page - 1) * limit,
      take: limit,
      include: PROPOSAL_INCLUDE,
    }),
  ]);
  return { rows, total };
};

export const findManyByProductIds = (
  productIds: string[],
  db: Db = prisma,
): Promise<ProductWithVariants[]> =>
  db.product.findMany({
    where: { productId: { in: productIds } },
    include: PRODUCT_INCLUDE,
  });

export const isProductIdTaken = async (productId: string, db: Db = prisma): Promise<boolean> =>
  (await db.product.findUnique({ where: { productId }, select: { id: true } })) !== null;

/** A proposal with who proposed it. Its sizes and offers as PRODUCT_INCLUDE. */
const PROPOSAL_INCLUDE = {
  ...PRODUCT_INCLUDE,
  merchant: { select: { id: true, name: true, shopName: true } },
} satisfies Prisma.ProductInclude;

export type ProposalRow = Prisma.ProductGetPayload<{ include: typeof PROPOSAL_INCLUDE }>;

/** One product with who proposed it, whatever its review status. */
export const findProposal = (productId: string, db: Db = prisma): Promise<ProposalRow | null> =>
  db.product.findUnique({ where: { productId }, include: PROPOSAL_INCLUDE });

// ---- Writes ----

/** Creates a product with its sizes. A taken `productId` fails with P2002. */
export const create = (
  product: ProductColumns,
  variants: VariantColumns[] = [],
  db: Db = prisma,
): Promise<ProductWithVariants> =>
  db.product.create({
    data: {
      ...product,
      ...(variants.length ? { variants: { create: variantRows(variants) } } : {}),
    },
    include: PRODUCT_INCLUDE,
  });

/**
 * Updates a product. Passing `variants` replaces its sizes: delete and
 * recreate, in its own transaction, so a failure can't leave the product
 * with no sizes.
 *
 * Shops' listings follow the new sizes in the same transaction: a size the
 * product no longer has is dropped from every listing, and a product moving
 * into sizes loses the shops' fixed-pack price and stock. A shop then prices
 * the new sizes itself; until it does, it simply doesn't sell them.
 */
export const update = (
  id: string,
  changes: ProductChanges,
  variants?: VariantColumns[],
): Promise<ProductWithVariants> =>
  transaction(async (tx) => {
    if (variants) {
      await tx.productVariant.deleteMany({ where: { productRef: id } });
      await tx.listingVariant.deleteMany({
        where: {
          listing: { productRef: id },
          variantId: { notIn: variants.map((v) => v.variantId) },
        },
      });
      if (variants.length > 0) {
        await tx.listing.updateMany({
          where: { productRef: id },
          data: { price: null, stockCount: null },
        });
      }
    }
    return tx.product.update({
      where: { id },
      data: {
        ...changes,
        ...(variants ? { variants: { create: variantRows(variants) } } : {}),
      },
      include: PRODUCT_INCLUDE,
    });
  });

/** Hides a product from shoppers. The row stays, for carts and history. */
export const retire = (
  id: string,
  db: Db = prisma,
): Promise<{ productId: string; isActive: boolean }> =>
  db.product.update({
    where: { id },
    data: { isActive: false },
    select: { productId: true, isActive: true },
  });

/** Moves a proposal through review. False if it was no longer in `from`. */
export const setApproval = async (
  id: string,
  from: ApprovalStatus[],
  to: ApprovalStatus,
  reviewNote: string | null,
  db: Db = prisma,
): Promise<boolean> => {
  const { count } = await db.product.updateMany({
    where: { id, approvalStatus: { in: from } },
    data: { approvalStatus: to, reviewNote },
  });
  return count === 1;
};

/**
 * Deletes a proposal outright, with its sizes and listings. Only for one
 * still in `statuses`: an unapproved product was never sold, so nothing
 * (no cart line, no order) refers to it.
 */
export const removeUnapproved = async (
  id: string,
  statuses: ApprovalStatus[],
  db: Db = prisma,
): Promise<boolean> =>
  (await db.product.deleteMany({ where: { id, approvalStatus: { in: statuses } } })).count === 1;

// ---- Stock ----

/**
 * Where a count lives: one size of a product (`variantId`), or the product
 * itself when it is sold as a fixed pack. Addressed by stable keys, not the
 * size's row id, because editing a product recreates its size rows.
 */
export interface StockSlot {
  productRef: string;
  variantId?: string;
}

/**
 * Sets a count. Returns false when the slot no longer exists in that shape,
 * e.g. the product gained or lost its sizes since it was read.
 */
export const setStock = async (
  { productRef, variantId }: StockSlot,
  stockCount: number,
  db: Db = prisma,
): Promise<boolean> => {
  const { count } = variantId
    ? await db.productVariant.updateMany({
        where: { productRef, variantId },
        data: { stockCount },
      })
    : await db.product.updateMany({
        where: { id: productRef, variants: { none: {} } },
        data: { stockCount },
      });
  return count === 1;
};

/**
 * Takes `quantity` off the shelf, only if that many are there and the
 * product is still sold. Guarded in SQL (`stockCount >= quantity`), so two
 * buyers can never both take the last one. Returns false when it couldn't.
 */
export const takeStock = async (
  { productRef, variantId }: StockSlot,
  quantity: number,
  db: Db = prisma,
): Promise<boolean> => {
  const { count } = variantId
    ? await db.productVariant.updateMany({
        where: {
          productRef,
          variantId,
          stockCount: { gte: quantity },
          product: { isActive: true },
        },
        data: { stockCount: { decrement: quantity } },
      })
    : await db.product.updateMany({
        where: { id: productRef, isActive: true, stockCount: { gte: quantity } },
        data: { stockCount: { decrement: quantity } },
      });
  return count === 1;
};

/**
 * Puts `quantity` back on the shelf, addressed the way an order item
 * records it (the product's public id and the size's id).
 */
export const returnStock = async (
  item: { productId: string; variantId: string | null; quantity: number },
  db: Db = prisma,
): Promise<void> => {
  const increment = { stockCount: { increment: item.quantity } };
  if (item.variantId) {
    await db.productVariant.updateMany({
      where: { variantId: item.variantId, product: { productId: item.productId } },
      data: increment,
    });
    return;
  }
  await db.product.updateMany({
    where: { productId: item.productId, stockCount: { not: null } },
    data: increment,
  });
};
