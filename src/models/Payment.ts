import { Schema, model } from "mongoose";

import { id, text, date, options, uniqueWhenSet } from "./shared/fields";
import { PAYMENT_STATUS } from "../types/payment.types";
import { type Doc } from "./db";

/**
 * One online payment for one checkout. A checkout may be several orders (one
 * per shop) and the customer pays once for all of them. Amounts are in paise,
 * the unit Razorpay works in.
 */
export interface IPayment {
  id: string;
  customerId: string;
  provider: string;
  /** Razorpay's order id ("order_..."), made before the customer pays. */
  providerOrderId: string;
  /** Razorpay's payment id ("pay_..."), once the money has arrived. */
  providerPaymentId: string | null;
  amountPaise: number;
  currency: string;
  /**
   * created → paid; or created → cancelled | expired, with the held stock
   * returned; or refund_due, when money arrives for a checkout that had
   * already lapsed.
   */
  status: string;
  /** Stock is held for the checkout until then. */
  expiresAt: Date;
  /** Why the last attempt failed. The customer may retry until expiresAt. */
  failureReason: string | null;
  /**
   * The checkout request's Idempotency-Key: a retried request gets this
   * payment back instead of holding the stock twice.
   */
  idempotencyKey: string | null;
  paidAt: Date | null;
  /** Paise returned to the customer so far (processed refunds only). */
  refundedPaise: number;
  /** When we last asked Razorpay whether this open checkout was paid; spaces those checks out. */
  reconciledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const PaymentSchema = new Schema<Doc<IPayment>>(
  {
    _id: id,
    customerId: { type: String, required: true },
    provider: { type: String, enum: ["razorpay"], default: "razorpay" },
    providerOrderId: { type: String, required: true },
    providerPaymentId: text,
    amountPaise: { type: Number, required: true, min: 1 },
    currency: { type: String, default: "INR" },
    status: {
      type: String,
      enum: Object.values(PAYMENT_STATUS),
      default: PAYMENT_STATUS.CREATED,
    },
    expiresAt: { type: Date, required: true },
    failureReason: text,
    idempotencyKey: text,
    paidAt: date,
    refundedPaise: { type: Number, default: 0, min: 0 },
    reconciledAt: date,
  },
  options,
);
PaymentSchema.index({ providerOrderId: 1 }, { unique: true });
PaymentSchema.index({ providerPaymentId: 1 }, uniqueWhenSet("providerPaymentId"));
PaymentSchema.index({ customerId: 1, idempotencyKey: 1 }, uniqueWhenSet("idempotencyKey"));
// The expiry sweep reads open checkouts by deadline.
PaymentSchema.index({ status: 1, expiresAt: 1 });
PaymentSchema.index({ customerId: 1, status: 1 });

const Payment = model<Doc<IPayment>>("Payment", PaymentSchema);

export default Payment;
