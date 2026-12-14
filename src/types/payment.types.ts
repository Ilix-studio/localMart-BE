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
  /** Everything paid has been returned to the customer (every refund processed). */
  REFUNDED: "refunded",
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

/**
 * A refund's lifecycle. `failed` with a `nextAttemptAt` is a retry waiting its turn; with none it is final and
 * an admin has been told.
 *
 *   pending -> processing -> processed
 *                   \-> failed -> (retry) processing ...
 */
export const REFUND_STATUS = {
  PENDING: "pending",
  PROCESSING: "processing",
  PROCESSED: "processed",
  FAILED: "failed",
} as const;

export type RefundStatus = (typeof REFUND_STATUS)[keyof typeof REFUND_STATUS];

/** Why a refund was made. */
export const REFUND_REASON = {
  MERCHANT_REJECTED: "merchant_rejected",
  MERCHANT_TIMEOUT: "merchant_timeout",
  PAID_AFTER_EXPIRY: "paid_after_expiry",
  UNFULFILLABLE: "unfulfillable",
  ADMIN: "admin",
} as const;

export type RefundReason = (typeof REFUND_REASON)[keyof typeof REFUND_REASON];
