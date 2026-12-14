import { Schema, model } from "mongoose";

import { date, id, options, text, uniqueWhenSet } from "./shared/fields";
import { REFUND_STATUS } from "../types/payment.types";
import { type Doc } from "./db";

/** One step in a refund's audit trail. Never edited or removed. */
export interface RefundEvent {
  at: Date;
  /** created, attempt, retry_scheduled, submitted, processed, failed, webhook, reconciled, ... */
  type: string;
  detail: string | null;
}

/**
 * Money going back to a customer for one payment, whole or in part. Amounts are in paise. The refund is
 * `processed` only once Razorpay says so (its webhook, or fetching it): submitting a request is not a
 * refund. `idempotencyKey` is unique, so asking twice for the same refund returns the first one.
 */
export interface IRefund {
  id: string;
  paymentId: string;
  /** The order this refunds (a shop rejected it); null when it refunds the whole payment. */
  orderId: string | null;
  /** Razorpay's payment id ("pay_..."): what the refund is made against. */
  providerPaymentId: string;
  /** Razorpay's refund id ("rfnd_..."), once Razorpay has accepted the request. */
  providerRefundId: string | null;
  amountPaise: number;
  /** One of REFUND_REASON. */
  reason: string;
  status: string;
  failureReason: string | null;
  /** How many times we have asked Razorpay. */
  attempts: number;
  /**
   * Razorpay answers a repeated idempotency key with the first result, even a failure. When Razorpay says a
   * refund failed and an admin retries it, the cycle goes up so the retry is a new request.
   */
  cycle: number;
  /** When a failed refund is tried again; null when it isn't waiting for a retry. */
  nextAttemptAt: Date | null;
  /** "system", or "admin:<id>" for a refund an administrator asked for. */
  requestedBy: string;
  idempotencyKey: string;
  processedAt: Date | null;
  events: RefundEvent[];
  createdAt: Date;
  updatedAt: Date;
}

const RefundEventSchema = new Schema<RefundEvent>(
  { at: { type: Date, required: true }, type: { type: String, required: true }, detail: text },
  { _id: false },
);

const RefundSchema = new Schema<Doc<IRefund>>(
  {
    _id: id,
    paymentId: { type: String, required: true },
    orderId: text,
    providerPaymentId: { type: String, required: true },
    providerRefundId: text,
    amountPaise: { type: Number, required: true, min: 1 },
    reason: { type: String, required: true },
    status: { type: String, enum: Object.values(REFUND_STATUS), default: REFUND_STATUS.PENDING },
    failureReason: text,
    attempts: { type: Number, default: 0, min: 0 },
    cycle: { type: Number, default: 0, min: 0 },
    nextAttemptAt: date,
    requestedBy: { type: String, default: "system" },
    idempotencyKey: { type: String, required: true },
    processedAt: date,
    events: { type: [RefundEventSchema], default: [] },
  },
  options,
);
RefundSchema.index({ idempotencyKey: 1 }, { unique: true });
RefundSchema.index({ providerRefundId: 1 }, uniqueWhenSet("providerRefundId"));
RefundSchema.index({ paymentId: 1, createdAt: 1 });
RefundSchema.index({ orderId: 1 });
// The retry job reads refunds that are due; the reconcile job reads the ones in flight.
RefundSchema.index({ status: 1, nextAttemptAt: 1 });
RefundSchema.index({ status: 1, updatedAt: 1 });

const Refund = model<Doc<IRefund>>("Refund", RefundSchema);

export default Refund;
