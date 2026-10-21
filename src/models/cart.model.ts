import prisma from "../config/prisma";
import type { Prisma } from "../generated/prisma/client";
import { Db } from "./db";
import { PRODUCT_INCLUDE } from "./product.model";

/**
 * Cart and CartItem (prisma/schema.prisma).
 *
 * One cart per customer, one line per product, size and seller. A
 * fixed-pack product's line has `variantId` "", and a line bought from Local
 * Mart's own stock has `sellerId` "" (neither null), so the unique key holds
 * for them too.
 */

/** Lines in the order they were added, each with its live product. */
export const CART_INCLUDE = {
  items: {
    orderBy: { createdAt: "asc" },
    include: { product: { include: PRODUCT_INCLUDE } },
  },
} satisfies Prisma.CartInclude;

type CartWithItems = Prisma.CartGetPayload<{ include: typeof CART_INCLUDE }>;
export type CartLine = CartWithItems["items"][number];

/** A line's identity: which cart, product (row id), size and seller. */
export interface LineKey {
  cartId: string;
  productRef: string;
  variantId: string;
  sellerId: string;
}

export const findLines = async (customerId: string, db: Db = prisma): Promise<CartLine[]> =>
  (await db.cart.findUnique({ where: { customerId }, include: CART_INCLUDE }))?.items ?? [];

/** The customer's cart, made on first use, and how many lines it has. */
export const ensureCart = async (
  customerId: string,
  db: Db = prisma,
): Promise<{ id: string; lineCount: number }> => {
  const cart = await db.cart.upsert({
    where: { customerId },
    create: { customerId },
    update: {},
    select: { id: true, _count: { select: { items: true } } },
  });
  return { id: cart.id, lineCount: cart._count.items };
};

/** How many of this product and size are in the cart; undefined if none. */
export const findLineQuantity = async (
  key: LineKey,
  db: Db = prisma,
): Promise<number | undefined> =>
  (
    await db.cartItem.findUnique({
      where: { cartId_productRef_variantId_sellerId: key },
      select: { quantity: true },
    })
  )?.quantity;

/** Adds to the line, or starts it. Incremented in SQL, so two quick taps both count. */
export const addToLine = async (key: LineKey, quantity: number, db: Db = prisma): Promise<void> => {
  await db.cartItem.upsert({
    where: { cartId_productRef_variantId_sellerId: key },
    create: { ...key, quantity },
    update: { quantity: { increment: quantity } },
  });
};

/**
 * A line in this customer's cart. Scoped by the customer, so a line id from
 * someone else's cart is simply not found.
 */
export const findCustomerLine = (
  customerId: string,
  itemId: string,
  db: Db = prisma,
): Promise<CartLine | null> =>
  db.cartItem.findFirst({
    where: { id: itemId, cart: { customerId } },
    include: { product: { include: PRODUCT_INCLUDE } },
  });

export const setLineQuantity = async (
  itemId: string,
  quantity: number,
  db: Db = prisma,
): Promise<void> => {
  await db.cartItem.update({ where: { id: itemId }, data: { quantity } });
};

/** Removes a line from this customer's cart. False if it wasn't there. */
export const removeCustomerLine = async (
  customerId: string,
  itemId: string,
  db: Db = prisma,
): Promise<boolean> => {
  const { count } = await db.cartItem.deleteMany({
    where: { id: itemId, cart: { customerId } },
  });
  return count > 0;
};

export const clearLines = async (customerId: string, db: Db = prisma): Promise<void> => {
  await db.cartItem.deleteMany({ where: { cart: { customerId } } });
};

/** Drops the lines for what was just bought, addressed as order items record them. */
export const removeBoughtLines = async (
  customerId: string,
  bought: { productId: string; variantId: string | null; merchantId: string | null }[],
  db: Db = prisma,
): Promise<void> => {
  if (bought.length === 0) return;
  await db.cartItem.deleteMany({
    where: {
      cart: { customerId },
      OR: bought.map((i) => ({
        product: { productId: i.productId },
        variantId: i.variantId ?? "",
        sellerId: i.merchantId ?? "",
      })),
    },
  });
};
