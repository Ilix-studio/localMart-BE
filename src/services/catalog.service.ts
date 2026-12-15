import { merchantDisplayName } from "../utils/merchantName";
import { transaction } from "../models/db";
import { JwtPayload } from "../types/auth.types";
import {
  APPROVAL_STATUS,
  ApprovalStatus,
  LOW_STOCK_THRESHOLD,
  toApprovalStatus,
} from "../types/catalog.types";
import { PageMeta, pageMeta } from "../utils/apiResponse";
import { newProductId } from "../utils/productId";
import ErrorResponse from "../utils/errorResponse";
import logger from "../utils/logger";
import type {
  CreateProductInput,
  ListProductsQuery,
  StockSyncInput,
  UpdateProductInput,
} from "../validators/catalog.validator";
import type { ProposalsQuery, ReviewProductInput } from "../validators/listing.validator";
import { assertCategoryExists } from "./category.service";
import { assertMayList, createListing, toOfferColumns } from "./listing.service";
import { notifyAdmins, notifyMerchant } from "./notification.service";
import {
  CatalogMode,
  countActiveProducts,
  findActiveProduct,
  findAnyProduct,
  findProductOwnership,
  findProductPage,
  findProductsByIds,
  findProposal,
  findProposals,
  hasAnyStock,
  hideProduct,
  insertProduct,
  isProductIdTaken,
  ProductDto,
  type ProductWithVariants,
  type ProposalRow,
  removeUnapprovedProduct,
  resolveCatalogMode,
  saveProductChanges,
  setProductApproval,
  setProductStock,
  type StockSlot,
  toProductDto,
  validateProduct,
} from "./product.service";

/** The signed-in admin making a change, for the log. */
type Actor = JwtPayload;

/** Where a stock sync came from. Only the warehouse's syncs alert admins. */
export type StockSource = { kind: "admin"; adminId: string } | { kind: "wms" };

// ---- Reads ----

export interface ProductPage {
  products: ProductDto[];
  mode: CatalogMode;
  page: PageMeta;
}

/**
 * A page of the public catalogue. In live mode the shelves drop anything with
 * no stock, unless the caller asks for sold-out products too
 * (`includeSoldOut`); in preview mode (nothing stocked yet) they show
 * everything.
 */
export const listProducts = async (query: ListProductsQuery): Promise<ProductPage> => {
  const { page, limit, includeSoldOut, ...filter } = query;
  const mode = resolveCatalogMode(await hasAnyStock());
  const { rows, total } = await findProductPage(
    { ...filter, inStock: includeSoldOut ? filter.inStock : mode === "live" || filter.inStock },
    { page, limit },
  );

  return {
    products: rows.map(toProductDto),
    mode,
    page: pageMeta(page, limit, total),
  };
};

/**
 * A page of every product on sale, stocked or not, for the admin's catalogue.
 * Unlike the shelves it ignores live mode: a product nobody stocks still has
 * to be found to be priced and stocked.
 */
export const listAllProducts = async (
  query: ListProductsQuery,
): Promise<Omit<ProductPage, "mode">> => {
  const { page, limit, ...filter } = query;
  const { rows, total } = await findProductPage(filter, { page, limit });
  return { products: rows.map(toProductDto), page: pageMeta(page, limit, total) };
};

/** One product, with its sizes, for the product page. */
export const getProduct = async (productId: string): Promise<ProductDto> => {
  const product = await findActiveProduct(productId);
  if (!product) throw ErrorResponse.notFound("Product not found");
  return toProductDto(product);
};

/**
 * Which mode the catalog is in, and how many products it holds.
 *
 * `preview` means no stock is connected yet: every product is listed and
 * stock status stays hidden. `live` means stock has arrived: only available
 * products are listed and status is shown.
 */
export const getCatalogStatus = async () => {
  const [anyStocked, total, available] = await Promise.all([
    hasAnyStock(),
    countActiveProducts(),
    countActiveProducts({ inStock: true }),
  ]);
  const mode = resolveCatalogMode(anyStocked);

  return {
    mode,
    showStock: mode === "live",
    total,
    available,
    unavailable: total - available,
  };
};

// ---- Writes (admin) ----

/** Runs the cross-field rules on a product as it will stand after a write. */
const assertValidProduct = (candidate: Parameters<typeof validateProduct>[0]): void => {
  const problem = validateProduct(candidate);
  if (problem) throw ErrorResponse.validation(problem);
};

/** The product's current values, in the shape validateProduct checks. */
const currentState = (product: ProductWithVariants) => ({
  productId: product.productId,
  name: product.name,
  image: product.image,
  category: product.category,
  subCategory: product.subCategory,
  requiresPrescription: product.requiresPrescription,
  price: product.price === null ? undefined : Number(product.price),
  stockCount: product.stockCount ?? undefined,
  variants: product.variants.map((v) => ({
    variantId: v.variantId,
    label: v.label,
    price: Number(v.price),
    stockCount: v.stockCount,
  })),
});

const assertIdFree = async (productId: string): Promise<void> => {
  // A create racing this one past the check fails on the unique key, which
  // errorMiddleware answers as 409 too.
  if (await isProductIdTaken(productId)) {
    throw ErrorResponse.conflict(`A product with id "${productId}" already exists`);
  }
};

/**
 * An admin adds a product to the catalogue. Its price and stock are Local
 * Mart's own; shops sell it through their own listings.
 */
export const createProduct = async (
  admin: Actor,
  input: CreateProductInput,
): Promise<ProductDto> => {
  const { productId: chosen, variants, ...fields } = input;
  const productId = chosen ?? newProductId();
  assertValidProduct({ ...fields, productId, variants });
  await assertCategoryExists(fields.category, fields.subCategory);
  if (chosen) await assertIdFree(chosen);

  const product = await insertProduct({ ...fields, productId }, variants);
  logger.info(`Product created: ${product.productId} by admin ${admin.id}`);
  return toProductDto(product);
};

/**
 * An admin changes a product: its catalogue details, Local Mart's price and
 * stock, its sizes, or whether it is sold at all. Shops' listings follow a
 * change of sizes (see saveProductChanges in product.service).
 */
export const updateProduct = async (
  admin: Actor,
  productId: string,
  input: UpdateProductInput,
): Promise<ProductDto> => {
  const product = await findAnyProduct(productId);
  if (!product) throw ErrorResponse.notFound("Product not found");

  const { variants, ...fields } = input;
  // Checked as the product will stand after the write, so a patch that only
  // sets `variants` is still checked against the existing price.
  const current = currentState(product);
  assertValidProduct({ ...current, ...fields, variants: variants ?? current.variants });
  if (fields.category !== undefined || fields.subCategory !== undefined) {
    await assertCategoryExists(fields.category ?? current.category, fields.subCategory ?? current.subCategory);
  }

  const updated = await saveProductChanges(product.id, fields, variants);
  logger.info(`Product updated: ${updated.productId} by admin ${admin.id}`);
  return toProductDto(updated);
};

/**
 * Retires a product rather than deleting the row: carts, listings and orders
 * still point at it, and a retired product can be brought back with
 * `isActive: true`. Nobody can sell it meanwhile, and public reads never
 * show it.
 */
export const retireProduct = async (
  admin: Actor,
  productId: string,
): Promise<{ id: string; isActive: boolean }> => {
  const product = await findProductOwnership(productId);
  if (!product) throw ErrorResponse.notFound("Product not found");

  const retired = await hideProduct(product.id);
  logger.info(`Product retired: ${retired.productId} by admin ${admin.id}`);
  return { id: retired.productId, isActive: retired.isActive };
};

// ---- Proposals (a merchant adds a product the catalogue lacks) ----

/** A product a merchant proposed, with where it stands in review. */
export interface ProposalDto extends ProductDto {
  approvalStatus: ApprovalStatus;
  /** Why an admin rejected it. */
  reviewNote?: string;
  proposedBy?: { id: string; name: string };
  createdAt: Date;
}

const toProposalDto = (product: ProposalRow): ProposalDto => ({
  ...toProductDto(product),
  approvalStatus: toApprovalStatus(product.approvalStatus),
  ...(product.reviewNote ? { reviewNote: product.reviewNote } : {}),
  ...(product.merchant
    ? {
        proposedBy: {
          id: product.merchant.id,
          name: merchantDisplayName(product.merchant),
        },
      }
    : {}),
  createdAt: product.createdAt,
});

const loadProposal = async (productId: string): Promise<ProposalDto> => {
  const product = await findProposal(productId);
  if (!product) throw ErrorResponse.notFound("Product not found");
  return toProposalDto(product);
};

/**
 * A merchant proposes a product the catalogue lacks. It is written as a
 * catalogue entry awaiting review, with the merchant's own listing at the
 * price and stock they sent; both stay hidden from shoppers and other shops
 * until an admin approves it. The prices on the product itself are the
 * catalogue's; Local Mart holds none of its stock.
 */
export const proposeProduct = async (
  merchantId: string,
  input: CreateProductInput,
): Promise<ProposalDto> => {
  // A merchant's switch is on their listing, not the catalogue entry.
  const { productId: chosen, variants, isActive: _ignored, ...fields } = input;
  const productId = chosen ?? newProductId();
  assertValidProduct({ ...fields, productId, variants });
  await assertCategoryExists(fields.category, fields.subCategory);
  await assertMayList(merchantId, fields.category);
  if (chosen) await assertIdFree(chosen);

  const sized = (variants?.length ?? 0) > 0;
  const { offer, sizes } = toOfferColumns(
    { productId, variants: variants ?? [] },
    sized
      ? { variants: variants?.map(({ variantId, price, stockCount }) => ({ variantId, price, stockCount })) }
      : { price: fields.price ?? undefined, stockCount: fields.stockCount ?? undefined },
    "create",
  );

  await transaction(async (tx) => {
    const product = await insertProduct(
      {
        ...fields,
        productId,
        merchantId,
        approvalStatus: APPROVAL_STATUS.PENDING,
        stockCount: sized ? null : 0,
      },
      variants?.map((v) => ({ ...v, stockCount: 0 })),
      tx,
    );
    await createListing(merchantId, product.id, offer, sizes, tx);
  });
  logger.info(`Product proposed: ${productId} by merchant ${merchantId}`);

  const proposal = await loadProposal(productId);
  void notifyAdmins(
    {
      title: "Product to review",
      body: `${proposal.proposedBy?.name ?? "A shop"} proposed "${proposal.name}"`,
      data: { type: "catalog.proposal", productId },
    },
    `Proposal ${productId}`,
  );
  return proposal;
};

/** This merchant's proposal. Another merchant's is simply not found. */
const findOwnProposal = async (merchantId: string, productId: string) => {
  const product = await findAnyProduct(productId);
  if (!product || product.merchantId !== merchantId) {
    throw ErrorResponse.notFound("Proposal not found");
  }
  return product;
};

/**
 * The merchant corrects a proposal still in review, or one that was rejected
 * (which sends it back for review). Once approved, the catalogue entry is the
 * admin's; the merchant changes only their own listing. Stock isn't set here:
 * the merchant's stock lives on their listing.
 */
export const updateProposal = async (
  merchantId: string,
  productId: string,
  input: UpdateProductInput,
): Promise<ProposalDto> => {
  const product = await findOwnProposal(merchantId, productId);
  if (product.approvalStatus === APPROVAL_STATUS.APPROVED) {
    throw ErrorResponse.invalidState(
      "This product is approved, so only an admin can change it. Change your price and stock on your listing.",
    );
  }

  const { variants, isActive: _switch, stockCount: _stock, ...fields } = input;
  if (fields.category !== undefined && fields.category !== product.category) {
    await assertMayList(merchantId, fields.category);
  }
  const current = currentState(product);
  assertValidProduct({ ...current, ...fields, variants: variants ?? current.variants });

  await saveProductChanges(
    product.id,
    { ...fields, approvalStatus: APPROVAL_STATUS.PENDING, reviewNote: null },
    variants?.map((v) => ({ ...v, stockCount: 0 })),
  );
  logger.info(`Proposal updated: ${productId} by merchant ${merchantId}`);
  return loadProposal(productId);
};

/** The merchant withdraws a proposal that was never approved. */
export const withdrawProposal = async (
  merchantId: string,
  productId: string,
): Promise<{ id: string; withdrawn: true }> => {
  const product = await findOwnProposal(merchantId, productId);
  const removed = await removeUnapprovedProduct(product.id, [
    APPROVAL_STATUS.PENDING,
    APPROVAL_STATUS.REJECTED,
  ]);
  if (!removed) {
    throw ErrorResponse.invalidState(
      "An approved product can't be withdrawn. Stop selling it from your stock instead.",
    );
  }
  logger.info(`Proposal withdrawn: ${productId} by merchant ${merchantId}`);
  return { id: productId, withdrawn: true };
};

export interface ProposalPage {
  proposals: ProposalDto[];
  page: PageMeta;
}

/** Proposals, newest first: the admin's review queue, or one merchant's own. */
export const listProposals = async (
  { status, page, limit }: ProposalsQuery,
  merchantId?: string,
): Promise<ProposalPage> => {
  const { rows, total } = await findProposals(
    { status, merchantId },
    { page, limit },
  );
  return { proposals: rows.map(toProposalDto), page: pageMeta(page, limit, total) };
};

/**
 * An admin approves a proposal (it goes on sale, and any shop may now list
 * it) or rejects it with a reason. A rejected proposal can still be approved
 * later; an approved one is retired, not rejected. The merchant is told.
 */
export const reviewProduct = async (
  admin: Actor,
  productId: string,
  { status, note }: ReviewProductInput,
): Promise<ProposalDto> => {
  const product = await findProductOwnership(productId);
  if (!product) throw ErrorResponse.notFound("Product not found");
  if (!product.merchantId) {
    throw ErrorResponse.invalidState("This product is the admin's own, not a proposal");
  }

  const from =
    status === APPROVAL_STATUS.APPROVED
      ? [APPROVAL_STATUS.PENDING, APPROVAL_STATUS.REJECTED]
      : [APPROVAL_STATUS.PENDING];
  const moved = await setProductApproval(
    product.id,
    from,
    status,
    status === APPROVAL_STATUS.REJECTED ? (note ?? null) : null,
  );
  if (!moved) {
    throw ErrorResponse.invalidState(`This product is already ${product.approvalStatus}`);
  }
  logger.info(`Proposal ${productId} ${status} by admin ${admin.id}`);

  void notifyMerchant(
    product.merchantId,
    status === APPROVAL_STATUS.APPROVED
      ? {
          title: "Product approved",
          body: `"${product.name}" is now on sale`,
          data: { type: "catalog.proposal_approved", productId },
        }
      : {
          title: "Product not approved",
          body: `"${product.name}": ${note ?? "see the review note"}`,
          data: { type: "catalog.proposal_rejected", productId },
        },
    `Proposal ${productId}`,
  );
  return loadProposal(productId);
};

// ---- Stock sync (warehouse or admin) ----

/**
 * One count to write. Addressed by stable keys (the product's `_id`, and the
 * size's `variantId`), which survive an edit of the product's sizes, so a sync
 * still lands on the right shelf.
 */
interface StockWrite extends StockSlot {
  row: number;
  name: string;
  stockCount: number;
}

/**
 * Resolves every row to the product or size it sets, before anything is
 * written, so one bad row rejects the batch instead of half-applying it.
 */
const resolveStockWrites = async (
  items: StockSyncInput["items"],
): Promise<StockWrite[]> => {
  const products = await findProductsByIds([
    ...new Set(items.map((r) => r.productId)),
  ]);
  const byId = new Map(products.map((p) => [p.productId, p]));

  return items.map((item, row) => {
    const product = byId.get(item.productId);
    if (!product) {
      throw ErrorResponse.notFound(`items[${row}]: product "${item.productId}" not found`);
    }

    if (product.variants.length === 0) {
      // A size for a product that has none means the sender's data is out of
      // step with the catalogue; writing the count to the product would hide that.
      if (item.variantId !== undefined) {
        throw ErrorResponse.validation(
          `items[${row}]: "${product.productId}" is not sold in sizes, drop variantId`,
        );
      }
      return { row, productRef: product.id, name: product.name, stockCount: item.stockCount };
    }

    const variant = product.variants.find((v) => v.variantId === item.variantId);
    if (!variant) {
      throw ErrorResponse.validation(
        `items[${row}]: "${product.productId}" is sold in sizes, pass a valid variantId`,
      );
    }
    return {
      row,
      productRef: product.id,
      variantId: variant.variantId,
      name: `${product.name}, ${variant.label}`,
      stockCount: item.stockCount,
    };
  });
};

/**
 * Writes the counts in one transaction. Each write must hit exactly one shelf:
 * if a product gained or lost its sizes since it was read, the batch is
 * refused (409) rather than written to the wrong place or silently skipped.
 */
const writeStock = (writes: StockWrite[]): Promise<void> =>
  transaction(
    async (tx) => {
      // Bounded by MAX_SYNC_ROWS; sequential, as a transaction runs one query at a time.
      for (const w of writes) {
        if (!(await setProductStock(w, w.stockCount, tx))) {
          throw ErrorResponse.invalidState(
            `items[${w.row}]: "${w.name}" changed while syncing. Send the batch again.`,
          );
        }
      }
    },
  );

/** "Warehouse updated 12 items · 2 sold out: Tomato, Rohu · 3 running low". */
const describeSync = (writes: StockWrite[]) => {
  const soldOut = writes.filter((w) => w.stockCount === 0);
  const low = writes.filter((w) => w.stockCount > 0 && w.stockCount <= LOW_STOCK_THRESHOLD);
  const names = soldOut.slice(0, 3).map((w) => w.name).join(", ");
  const more = soldOut.length > 3 ? ` +${soldOut.length - 3} more` : "";

  return {
    title: "Warehouse stock updated",
    body: [
      `Warehouse updated ${writes.length} item${writes.length === 1 ? "" : "s"}`,
      soldOut.length ? `${soldOut.length} sold out: ${names}${more}` : "",
      low.length ? `${low.length} running low` : "",
    ]
      .filter(Boolean)
      .join(" · "),
    data: {
      type: "catalog.stock_synced",
      updated: String(writes.length),
      soldOut: String(soldOut.length),
      lowStock: String(low.length),
    },
  };
};

/**
 * Sets stock counts in bulk, all in one transaction. The first non-zero
 * count flips the catalog from `preview` to `live`.
 *
 * A sync from the warehouse tells every admin what changed, automatically:
 * what sold out and what is running low. The push goes after the commit and
 * never fails the sync.
 */
export const syncStock = async (
  items: StockSyncInput["items"],
  source: StockSource,
): Promise<{ updated: number; mode: CatalogMode }> => {
  const writes = await resolveStockWrites(items);
  await writeStock(writes);
  logger.info(
    `Catalog stock synced: ${writes.length} row(s) by ${
      source.kind === "wms" ? "WMS" : `admin ${source.adminId}`
    }`,
  );

  if (source.kind === "wms") {
    void notifyAdmins(describeSync(writes), "Warehouse stock sync");
  }

  return {
    updated: writes.length,
    mode: resolveCatalogMode(await hasAnyStock()),
  };
};
