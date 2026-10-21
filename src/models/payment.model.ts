import prisma from "../config/prisma";
import type { Prisma } from "../generated/prisma/client";
import { PAYMENT_STATUS, PaymentStatus } from "../types/payment.types";
import { Db } from "./db";
import { ORDER_INCLUDE } from "./order.model";

/**
 * Payment (prisma/schema.prisma): one per checkout, covering an order per
 * shop. `providerOrderId` is the Razorpay order it is paid against.
 *
 * Status moves only forward, and every move is a guarded update (`where
 * status = <from>`), so two writers racing on one payment can't both win:
 *
 *   created -> paid | cancelled | expired
 *   cancelled | expired -> refund_due   (the money arrived after it lapsed)
 */

export const PAYMENT_INCLUDE = {
  orders: { include: ORDER_INCLUDE, orderBy: { number: "asc" } },
} satisfies Prisma.PaymentInclude;

export type PaymentWithOrders = Prisma.PaymentGetPayload<{ include: typeof PAYMENT_INCLUDE }>;

/** An order a new payment covers, with its items. */
export type NewOrder = Omit<Prisma.OrderUncheckedCreateWithoutPaymentInput, "items"> & {
  items: Prisma.OrderItemUncheckedCreateWithoutOrderInput[];
};

export type NewPayment = Omit<Prisma.PaymentUncheckedCreateInput, "orders"> & {
  orders: NewOrder[];
};

/** A payment with the orders it covers, written together. */
export const createWithOrders = (
  { orders, ...payment }: NewPayment,
  db: Db = prisma,
): Promise<PaymentWithOrders> =>
  db.payment.create({
    data: {
      ...payment,
      orders: {
        create: orders.map(({ items, ...order }) => ({ ...order, items: { create: items } })),
      },
    },
    include: PAYMENT_INCLUDE,
  });

// ---- Reads ----

/** One of this customer's payments. Someone else's is simply not found. */
export const findForCustomer = (
  customerId: string,
  paymentId: string,
  db: Db = prisma,
): Promise<PaymentWithOrders | null> =>
  db.payment.findFirst({ where: { id: paymentId, customerId }, include: PAYMENT_INCLUDE });

/** The same lookup, without the orders, for a check before a write. */
export const findRefForCustomer = (
  customerId: string,
  paymentId: string,
  db: Db = prisma,
): Promise<{ id: string; providerOrderId: string } | null> =>
  db.payment.findFirst({
    where: { id: paymentId, customerId },
    select: { id: true, providerOrderId: true },
  });

export const findByIdempotencyKey = (
  customerId: string,
  idempotencyKey: string,
  db: Db = prisma,
): Promise<PaymentWithOrders | null> =>
  db.payment.findUnique({
    where: { customerId_idempotencyKey: { customerId, idempotencyKey } },
    include: PAYMENT_INCLUDE,
  });

export const findByProviderOrderId = (
  providerOrderId: string,
  db: Db = prisma,
): Promise<{ id: string; customerId: string; amountPaise: number } | null> =>
  db.payment.findUnique({
    where: { providerOrderId },
    select: { id: true, customerId: true, amountPaise: true },
  });

/**
 * This customer's open (unpaid) payments, except one started with
 * `exceptKey`: the request retrying that one must not cancel it.
 */
export const findOpenIds = async (
  customerId: string,
  exceptKey?: string,
  db: Db = prisma,
): Promise<string[]> => {
  const open = await db.payment.findMany({
    where: {
      customerId,
      status: PAYMENT_STATUS.CREATED,
      ...(exceptKey
        ? { OR: [{ idempotencyKey: null }, { idempotencyKey: { not: exceptKey } }] }
        : {}),
    },
    select: { id: true },
  });
  return open.map((p) => p.id);
};

/** Open payments past their hold, oldest first. */
export const findExpiredIds = async (
  now: Date,
  limit: number,
  db: Db = prisma,
): Promise<string[]> => {
  const due = await db.payment.findMany({
    where: { status: PAYMENT_STATUS.CREATED, expiresAt: { lt: now } },
    orderBy: { expiresAt: "asc" },
    take: limit,
    select: { id: true },
  });
  return due.map((p) => p.id);
};

// ---- Status moves (each true only for the writer that made it) ----

/** created -> cancelled | expired. */
export const closeOpen = async (
  paymentId: string,
  status: typeof PAYMENT_STATUS.CANCELLED | typeof PAYMENT_STATUS.EXPIRED,
  db: Db = prisma,
): Promise<boolean> => {
  const { count } = await db.payment.updateMany({
    where: { id: paymentId, status: PAYMENT_STATUS.CREATED },
    data: { status },
  });
  return count === 1;
};

/** created -> paid. */
export const markPaid = async (
  paymentId: string,
  providerPaymentId: string,
  paidAt: Date,
  db: Db = prisma,
): Promise<boolean> => {
  const { count } = await db.payment.updateMany({
    where: { id: paymentId, status: PAYMENT_STATUS.CREATED },
    data: { status: PAYMENT_STATUS.PAID, providerPaymentId, paidAt, failureReason: null },
  });
  return count === 1;
};

/** cancelled | expired -> refund_due. */
export const markRefundDue = async (
  paymentId: string,
  providerPaymentId: string,
  paidAt: Date,
  db: Db = prisma,
): Promise<boolean> => {
  const lapsed: PaymentStatus[] = [PAYMENT_STATUS.CANCELLED, PAYMENT_STATUS.EXPIRED];
  const { count } = await db.payment.updateMany({
    where: { id: paymentId, status: { in: lapsed } },
    data: { status: PAYMENT_STATUS.REFUND_DUE, providerPaymentId, paidAt },
  });
  return count === 1;
};

/** Keeps why the last attempt failed, while the payment is still open. */
export const recordFailure = async (
  providerOrderId: string,
  reason: string,
  db: Db = prisma,
): Promise<void> => {
  await db.payment.updateMany({
    where: { providerOrderId, status: PAYMENT_STATUS.CREATED },
    data: { failureReason: reason },
  });
};
