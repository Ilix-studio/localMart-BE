import { merchantDisplayName } from "../utils/merchantName";
import type { QueryFilter } from "mongoose";

import Counter from "../models/Counter";
import Customer, { type ICustomer } from "../models/Customer";
import { Db, Doc, toRow } from "../models/db";
import type { IDriver } from "../models/Driver";
import Merchant, { type IMerchant } from "../models/Merchant";
import Order, { type IOrder, type OrderItem } from "../models/Order";
import Payment from "../models/Payment";
import { ORDER_STATUS, OrderStatus } from "../types/order.types";
import { PAYMENT_STATUS } from "../types/payment.types";

// ---- Queries ----

/*
 * An order's items live inside it, each recording its
 * product by public id and size id, with the name and price as they were
 * when it was bought.
 */

/** An order with who placed it and the shop fulfilling it: what toOrderDto reads. */
export type OrderWithDetails = IOrder & {
  customer?: Pick<ICustomer, "name" | "phoneNumber">;
  merchant: (Pick<IMerchant, "id" | "name" | "shopName" | "area" | "location" | "shopPhotoUrl">) | null;
};

/** A new order. Its number is given when it is written. */
export type NewOrder = Pick<
  IOrder,
  | "customerId"
  | "addressLabel"
  | "addressLine1"
  | "addressCity"
  | "addressState"
  | "addressPincode"
  | "paymentMethod"
  | "total"
  | "items"
> &
  Partial<Pick<IOrder, "merchantId" | "status" | "driverPayout" | "paymentId" | "addressLocation">>;

export interface OrderedQuantity {
  productId: string;
  variantId: string | null;
  /** The shop it was bought from; null for Local Mart's own stock. */
  merchantId: string | null;
  quantity: number;
}

/** Attaches each order's customer (name and phone) and shop. */
const withOrderDetails = async (orders: IOrder[], db?: Db): Promise<OrderWithDetails[]> => {
  if (orders.length === 0) return [];
  const customerIds = [...new Set(orders.map((o) => o.customerId))];
  const merchantIds = [...new Set(orders.flatMap((o) => (o.merchantId ? [o.merchantId] : [])))];

  // One after the other: inside a transaction, a session runs one query at a time.
  const customers = await Customer.find(
    { _id: { $in: customerIds } },
    { name: 1, phoneNumber: 1 },
    { session: db },
  ).lean<Pick<Doc<ICustomer>, "_id" | "name" | "phoneNumber">[]>();
  const merchants = merchantIds.length
    ? await Merchant.find(
        { _id: { $in: merchantIds } },
        { name: 1, shopName: 1, area: 1, location: 1, shopPhotoUrl: 1 },
        { session: db },
      ).lean<Pick<Doc<IMerchant>, "_id" | "name" | "shopName" | "area" | "location" | "shopPhotoUrl">[]>()
    : [];

  const customerById = new Map(customers.map(({ _id, ...c }) => [_id, c]));
  const merchantById = new Map(merchants.map((m) => [m._id, toRow(m)]));
  return orders.map((o) => ({
    ...o,
    customer: customerById.get(o.customerId),
    merchant: (o.merchantId && merchantById.get(o.merchantId)) || null,
  }));
};

/** Orders matching `filter`, in `sort` order, with their details. */
export const findOrdersWithDetails = async (
  filter: QueryFilter<Doc<IOrder>>,
  { sort = { createdAt: -1 }, limit }: { sort?: Record<string, 1 | -1>; limit?: number } = {},
  db?: Db,
): Promise<OrderWithDetails[]> => {
  const query = Order.find(filter, null, { session: db }).sort({ ...sort, _id: 1 });
  if (limit) query.limit(limit);
  return withOrderDetails((await query.lean<Doc<IOrder>[]>()).map(toRow), db);
};

/** One order with its details; null if there is none. */
export const findOrderWithDetails = async (
  filter: QueryFilter<Doc<IOrder>>,
  db?: Db,
): Promise<OrderWithDetails | null> => (await findOrdersWithDetails(filter, { limit: 1 }, db))[0] ?? null;

/**
 * Reserves `count` order numbers and returns them in order.
 *
 * Taken outside any transaction, on purpose: the counter is one document
 * every checkout writes, and inside transactions concurrent checkouts would
 * keep conflicting on it. A checkout that then fails leaves a gap, as a
 * Postgres sequence did.
 */
const nextOrderNumbers = async (count: number): Promise<number[]> => {
  const counter = await Counter.findOneAndUpdate(
    { _id: "orderNumber" },
    { $inc: { seq: count } },
    { upsert: true, returnDocument: "after" },
  ).lean<{ seq: number }>();
  if (!counter) throw new Error("The order number counter was not made");
  return Array.from({ length: count }, (_, i) => counter.seq - count + 1 + i);
};

/** Writes orders, numbered in the order given, and returns them with their details. */
export const createOrders = async (orders: NewOrder[], db?: Db): Promise<OrderWithDetails[]> => {
  if (orders.length === 0) return [];
  const numbers = await nextOrderNumbers(orders.length);
  const docs = await Order.create(
    // An order created already `placed` reached the shop now; a checkout order is stamped when it is paid.
    orders.map((o, i) => ({
      ...o,
      number: numbers[i],
      placedAt: o.status === undefined || o.status === ORDER_STATUS.PLACED ? new Date() : null,
    })),
    { session: db, ordered: true },
  );
  return withOrderDetails(
    docs.map((d) => toRow(d.toObject<Doc<IOrder>>())),
    db,
  );
};

const orderedQuantities = (orders: Pick<IOrder, "items">[]): OrderedQuantity[] =>
  orders.flatMap((o) =>
    o.items.map(({ productId, variantId, merchantId, quantity }) => ({
      productId,
      variantId,
      merchantId,
      quantity,
    })),
  );

/** What this customer's open (unpaid, not lapsed) checkout is holding. */
export const findHeldItems = async (customerId: string): Promise<OrderedQuantity[]> => {
  const open = await Payment.distinct("_id", { customerId, status: PAYMENT_STATUS.CREATED });
  if (open.length === 0) return [];
  const orders = await Order.find(
    { customerId, paymentId: { $in: open }, status: ORDER_STATUS.AWAITING_PAYMENT },
    { items: 1 },
  ).lean<Pick<IOrder, "items">[]>();
  return orderedQuantities(orders);
};

/** Every item a payment covers, across all its orders. */
export const findItemsOfPayment = async (paymentId: string, db?: Db): Promise<OrderedQuantity[]> =>
  orderedQuantities(
    await Order.find({ paymentId }, { items: 1 }, { session: db }).lean<Pick<IOrder, "items">[]>(),
  );

/** Moves a payment's orders from one status to the next. Others are left alone. */
export const moveOrdersOfPayment = async (
  paymentId: string,
  from: OrderStatus,
  to: OrderStatus,
  db?: Db,
): Promise<number> =>
  (await Order.updateMany({ paymentId, status: from }, { $set: { status: to, ...(to === ORDER_STATUS.PLACED ? { placedAt: new Date() } : {}) } }, { session: db }))
    .matchedCount;

export const findOrdersOfPayment = (paymentId: string, db?: Db): Promise<OrderWithDetails[]> =>
  findOrdersWithDetails({ paymentId }, { sort: { number: 1 } }, db);

// ---- Wire shape ----

export interface OrderItemDto {
  productId: string;
  variantId?: string;
  name: string;
  price: number;
  quantity: number;
}

export interface OrderAddressDto {
  label: string;
  line1: string;
  city: string;
  state: string;
  pincode: string;
}

export interface OrderDto {
  id: string;
  /** The short number people say out loud ("1039"). */
  number: number;
  customer: { id: string; name?: string; phoneNumber?: string };
  /** The shop fulfilling this order, when the caller included it. */
  merchant?: { id: string; name: string; area?: string };
  items: OrderItemDto[];
  address: OrderAddressDto;
  paymentMethod: string;
  total: number;
  status: OrderStatus;
  /** What a driver earns for this drop (rupees). */
  driverPayout: number;
  driverId?: string;
  createdAt: Date;
  readyAt?: Date;
  deliveredAt?: Date;
  /** After a rejection or cancellation of a paid order: pending, processed or failed. Absent otherwise. */
  refundStatus?: string;
}

/** An order with its lines, and the relations the caller chose to include. */
export type OrderWithItems = IOrder & {
  items: OrderItem[];
  customer?: Pick<ICustomer, "name" | "phoneNumber">;
  merchant?: Pick<IMerchant, "id" | "name" | "shopName" | "area" | "location" | "shopPhotoUrl"> | null;
  driver?: Pick<IDriver, "id" | "name"> | null;
};

const toOrderItemDto = (item: OrderItem): OrderItemDto => ({
  productId: item.productId,
  variantId: item.variantId ?? undefined,
  name: item.name,
  price: Number(item.price),
  quantity: item.quantity,
});

/**
 * Mirrors toProductDto/toCustomerProfile: database internals never reach the
 * client. Customer and merchant details are present when the caller included
 * those relations.
 */
export const toOrderDto = (order: OrderWithItems): OrderDto => ({
  id: order.id,
  number: order.number,
  customer: {
    id: order.customerId,
    name: order.customer?.name ?? undefined,
    phoneNumber: order.customer?.phoneNumber ?? undefined,
  },
  ...(order.merchant
    ? {
        merchant: {
          id: order.merchant.id,
          name: merchantDisplayName(order.merchant),
          area: order.merchant.area ?? undefined,
        },
      }
    : {}),
  items: order.items.map(toOrderItemDto),
  address: {
    label: order.addressLabel,
    line1: order.addressLine1,
    city: order.addressCity,
    state: order.addressState,
    pincode: order.addressPincode,
  },
  paymentMethod: order.paymentMethod,
  total: Number(order.total),
  status: order.status as OrderStatus,
  driverPayout: Number(order.driverPayout),
  driverId: order.driverId ?? undefined,
  createdAt: order.createdAt,
  readyAt: order.readyAt ?? undefined,
  deliveredAt: order.deliveredAt ?? undefined,
  refundStatus: order.refundStatus ?? undefined,
});
