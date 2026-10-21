import prisma from "../config/prisma";
import type { Prisma } from "../generated/prisma/client";
import { ORDER_STATUS, OrderStatus } from "../types/order.types";
import { PAYMENT_STATUS } from "../types/payment.types";
import { Db } from "./db";

/**
 * Order and OrderItem (prisma/schema.prisma), as checkout and payment use
 * them. An order item records its product by public id and size id, with
 * the name and price as they were when it was bought.
 */

/** What a caller must include to get a full OrderDto back (toOrderDto). */
export const ORDER_INCLUDE = {
  items: true,
  customer: { select: { name: true, phoneNumber: true } },
  merchant: { select: { id: true, name: true, shopName: true, area: true } },
} as const;

export type OrderWithDetails = Prisma.OrderGetPayload<{ include: typeof ORDER_INCLUDE }>;

export interface OrderedQuantity {
  productId: string;
  variantId: string | null;
  /** The shop it was bought from; null for Local Mart's own stock. */
  merchantId: string | null;
  quantity: number;
}

const ORDERED_QUANTITY = {
  productId: true,
  variantId: true,
  merchantId: true,
  quantity: true,
} satisfies Prisma.OrderItemSelect;

/** What this customer's open (unpaid, not lapsed) checkout is holding. */
export const findHeldItems = (customerId: string, db: Db = prisma): Promise<OrderedQuantity[]> =>
  db.orderItem.findMany({
    where: {
      order: {
        customerId,
        status: ORDER_STATUS.AWAITING_PAYMENT,
        payment: { status: PAYMENT_STATUS.CREATED },
      },
    },
    select: ORDERED_QUANTITY,
  });

/** Every item a payment covers, across all its orders. */
export const findItemsOfPayment = (paymentId: string, db: Db = prisma): Promise<OrderedQuantity[]> =>
  db.orderItem.findMany({
    where: { order: { paymentId } },
    select: ORDERED_QUANTITY,
  });

/** Moves a payment's orders from one status to the next. Others are left alone. */
export const moveOrdersOfPayment = async (
  paymentId: string,
  from: OrderStatus,
  to: OrderStatus,
  db: Db = prisma,
): Promise<number> =>
  (await db.order.updateMany({ where: { paymentId, status: from }, data: { status: to } })).count;

export const findOrdersOfPayment = (
  paymentId: string,
  db: Db = prisma,
): Promise<OrderWithDetails[]> =>
  db.order.findMany({
    where: { paymentId },
    include: ORDER_INCLUDE,
    orderBy: { number: "asc" },
  });
