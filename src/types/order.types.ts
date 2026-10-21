/**
 * The order lifecycle. The merchant owns everything up to `ready`; the driver
 * owns the rest. `rejected` is a merchant's way out of a `placed` order.
 *
 * A checkout order starts as `awaiting_payment`, holding its stock, and
 * becomes `placed` once paid, or `cancelled` (stock returned) if the
 * checkout is abandoned or lapses. A shop never sees either of those.
 */
export const ORDER_STATUS = {
  AWAITING_PAYMENT: "awaiting_payment",
  CANCELLED: "cancelled",
  PLACED: "placed",
  ACCEPTED: "accepted",
  PACKING: "packing",
  READY: "ready",
  OUT_FOR_DELIVERY: "out_for_delivery",
  DELIVERED: "delivered",
  REJECTED: "rejected",
} as const;

export type OrderStatus = (typeof ORDER_STATUS)[keyof typeof ORDER_STATUS];

/** Orders that never reached a shop: unpaid, or cancelled before payment. */
export const UNPAID_STATUSES: OrderStatus[] = [
  ORDER_STATUS.AWAITING_PAYMENT,
  ORDER_STATUS.CANCELLED,
];

/** The only moves a merchant can make. Later stages belong to the driver. */
export const MERCHANT_TRANSITIONS: Partial<Record<OrderStatus, OrderStatus[]>> = {
  [ORDER_STATUS.PLACED]: [ORDER_STATUS.ACCEPTED, ORDER_STATUS.REJECTED],
  [ORDER_STATUS.ACCEPTED]: [ORDER_STATUS.PACKING],
  [ORDER_STATUS.PACKING]: [ORDER_STATUS.READY],
};

/** The statuses a driver is actively carrying (accepted, or picked up). */
export const DRIVER_ACTIVE_STATUSES: OrderStatus[] = [
  ORDER_STATUS.READY,
  ORDER_STATUS.OUT_FOR_DELIVERY,
];

/**
 * What a driver earns per drop, in rupees. A flat fee until distance-based
 * pricing exists; stored on the order at creation so changing it later does
 * not rewrite what drivers were already promised.
 */
export const DRIVER_PAYOUT_RUPEES = Number(process.env.DRIVER_PAYOUT_RUPEES ?? 45);
