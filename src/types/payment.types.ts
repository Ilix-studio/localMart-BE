/**
 * A checkout's payment. `created` holds the stock until `expiresAt`; the
 * customer may retry a failed attempt inside that window.
 */
export const PAYMENT_STATUS = {
  CREATED: "created",
  PAID: "paid",
  /** The customer walked away. Stock returned. */
  CANCELLED: "cancelled",
  /** Nobody paid in time. Stock returned. */
  EXPIRED: "expired",
  /** Paid after the checkout lapsed: the stock is gone, the money must go back. */
  REFUND_DUE: "refund_due",
} as const;

export type PaymentStatus = (typeof PAYMENT_STATUS)[keyof typeof PAYMENT_STATUS];

/** What Order.paymentMethod records for a checkout paid online. */
export const ONLINE_PAYMENT_METHOD = "razorpay";

/**
 * How long a checkout holds its stock. The client's Razorpay Checkout should
 * time out sooner, so a late payment (which becomes a refund) stays rare.
 */
export const CHECKOUT_HOLD_MINUTES = 15;

/** Razorpay will not take an order below ₹1. */
export const MIN_PAYMENT_PAISE = 100;
