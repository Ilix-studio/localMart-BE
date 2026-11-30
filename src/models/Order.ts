import { Schema, model } from "mongoose";

import { id, text, date, geoPoint, money, options } from "./shared/fields";
import { ORDER_STATUS } from "../types/order.types";
import { ONLINE_PAYMENT_METHOD } from "../types/payment.types";
import { type Doc } from "./db";
import type { GeoPoint } from "../types/geo.types";

/**
 * What was bought, as it was at purchase time: kept inside its order and
 * deliberately not a link to the product, so a product's price or name
 * changing later can't rewrite past orders.
 */
export interface OrderItem {
  productId: string;
  variantId: string | null;
  name: string;
  price: number;
  quantity: number;
  merchantId: string | null;
}

const OrderItemSchema = new Schema<OrderItem>(
  {
    productId: { type: String, required: true },
    variantId: text,
    name: { type: String, required: true },
    price: { ...money, required: true },
    quantity: { type: Number, required: true, min: 1 },
    merchantId: text,
  },
  { _id: false },
);

export interface IOrder {
  id: string;
  /**
   * The short number people say out loud ("#1039"). Sequential across all
   * orders, from the `counters` collection (order.service.ts).
   */
  number: number;
  customerId: string;
  /**
   * One order per merchant: a mixed cart is split at checkout so each shop
   * sees and fulfils only its own items. Null for Local Mart's own stock.
   */
  merchantId: string | null;
  /** Set when a driver accepts the delivery; null until then. */
  driverId: string | null;
  /** What the driver earns for this drop. */
  driverPayout: number;
  readyAt: Date | null;
  deliveredAt: Date | null;
  /**
   * Delivery address at order time — a snapshot, not a link to the saved
   * address: that may be edited or deleted after the order.
   */
  addressLabel: string;
  addressLine1: string;
  addressCity: string;
  addressState: string;
  addressPincode: string;
  /** The address's pinned door, if it had one. Delivery trips end here. */
  addressLocation: GeoPoint | null;
  paymentMethod: string;
  /** The online payment this order was checked out with. Null for older orders. */
  paymentId: string | null;
  total: number;
  /**
   * awaiting_payment → placed (or cancelled, if the checkout lapsed), then
   * placed → accepted → packing → ready → out_for_delivery → delivered, or
   * rejected. The merchant owns up to ready, the driver the rest.
   */
  status: string;
  createdAt: Date;
  updatedAt: Date;
  items: OrderItem[];
}

const OrderSchema = new Schema<Doc<IOrder>>(
  {
    _id: id,
    number: { type: Number, required: true },
    customerId: { type: String, required: true },
    merchantId: text,
    driverId: text,
    driverPayout: { ...money, default: 0 },
    readyAt: date,
    deliveredAt: date,
    addressLabel: { type: String, required: true },
    addressLine1: { type: String, required: true },
    addressCity: { type: String, required: true },
    addressState: { type: String, required: true },
    addressPincode: { type: String, required: true },
    addressLocation: geoPoint,
    paymentMethod: {
      type: String,
      required: true,
      enum: ["gpay", "phonepe", ONLINE_PAYMENT_METHOD],
    },
    paymentId: text,
    total: { ...money, required: true },
    status: { type: String, enum: Object.values(ORDER_STATUS), default: ORDER_STATUS.PLACED },
    items: { type: [OrderItemSchema], default: [] },
  },
  options,
);
OrderSchema.index({ number: 1 }, { unique: true });
OrderSchema.index({ customerId: 1, createdAt: -1 });
OrderSchema.index({ paymentId: 1 });
OrderSchema.index({ merchantId: 1, status: 1, createdAt: -1 });
OrderSchema.index({ driverId: 1, status: 1 });
OrderSchema.index({ status: 1, driverId: 1, createdAt: -1 });
// The admin order list reads newest-first.
OrderSchema.index({ createdAt: -1 });

const Order = model<Doc<IOrder>>("Order", OrderSchema);

export default Order;
