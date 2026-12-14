import { Db, toRow, transaction } from "../models/db";
import Payment from "../models/Payment";
import { ORDER_STATUS } from "../types/order.types";
import { PAYMENT_STATUS, PaymentStatus, REFUND_REASON } from "../types/payment.types";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import logger from "../utils/logger";
import { toRupees } from "../utils/money";
import {
  VerifyPaymentInput,
  webhookEventSchema,
} from "../validators/payment.validator";
import { removeBoughtLines } from "./cart.service";
import { tellOrder } from "./customerNotice.service";
import { handleRefundWebhook, requestRefund } from "./refund.service";
import { CheckoutDto, findCustomerPaymentRef, loadCheckout } from "./checkout.service";
import { notifyAdmins, notifyNewOrder } from "./notification.service";
import { findItemsOfPayment, findOrdersOfPayment, moveOrdersOfPayment } from "./order.service";
import {
  isValidPaymentSignature,
  isValidWebhookSignature,
} from "./razorpay.service";

// ---- Payment queries ----

const findPaymentByProviderOrderId = async (
  providerOrderId: string,
): Promise<{ id: string; customerId: string; amountPaise: number } | null> => {
  const doc = await Payment.findOne(
    { providerOrderId },
    { customerId: 1, amountPaise: 1 },
  ).lean<{ _id: string; customerId: string; amountPaise: number }>();
  return doc && toRow(doc);
};

// Status moves, each true only for the writer that made it. Every move is a
// guarded update (the filter holds `status: <from>`), so two writers racing on
// one payment can't both win.

/** created -> paid. */
const markPaymentPaid = async (
  paymentId: string,
  providerPaymentId: string,
  paidAt: Date,
  db?: Db,
): Promise<boolean> => {
  const { matchedCount } = await Payment.updateOne(
    { _id: paymentId, status: PAYMENT_STATUS.CREATED },
    { $set: { status: PAYMENT_STATUS.PAID, providerPaymentId, paidAt, failureReason: null } },
    { session: db },
  );
  return matchedCount === 1;
};

/** cancelled | expired -> refund_due. */
const markPaymentRefundDue = async (
  paymentId: string,
  providerPaymentId: string,
  paidAt: Date,
  db?: Db,
): Promise<boolean> => {
  const lapsed: PaymentStatus[] = [PAYMENT_STATUS.CANCELLED, PAYMENT_STATUS.EXPIRED];
  const { matchedCount } = await Payment.updateOne(
    { _id: paymentId, status: { $in: lapsed } },
    { $set: { status: PAYMENT_STATUS.REFUND_DUE, providerPaymentId, paidAt } },
    { session: db },
  );
  return matchedCount === 1;
};

// ---- Payments ----

type Outcome = "placed" | "refund_due" | "unchanged";

/**
 * Records that Razorpay took the money for a checkout. Both the client's
 * verify call and the webhook land here, in either order and as often as
 * they like: only the first one changes anything.
 *
 * Paid in time, the orders become `placed`, the bought lines leave the cart,
 * and the shops and admins are told. Paid after the checkout lapsed, the
 * stock has already gone back, so the payment is marked `refund_due` and the
 * admins are told to refund it.
 */
export const confirmPayment = async (
  providerOrderId: string,
  providerPaymentId: string,
): Promise<void> => {
  const payment = await findPaymentByProviderOrderId(providerOrderId);
  if (!payment) {
    logger.warn(`Razorpay payment ${providerPaymentId} is for unknown order ${providerOrderId}`);
    return;
  }

  const outcome = await transaction(async (tx): Promise<Outcome> => {
    const paidAt = new Date();

    if (await markPaymentPaid(payment.id, providerPaymentId, paidAt, tx)) {
      await moveOrdersOfPayment(
        payment.id,
        ORDER_STATUS.AWAITING_PAYMENT,
        ORDER_STATUS.PLACED,
        tx,
      );
      const bought = await findItemsOfPayment(payment.id, tx);
      await removeBoughtLines(payment.customerId, bought, tx);
      return "placed";
    }

    return (await markPaymentRefundDue(payment.id, providerPaymentId, paidAt, tx))
      ? "refund_due"
      : "unchanged";
  });

  // Pushes go after the commit and never fail the payment.
  if (outcome === "placed") {
    const orders = await findOrdersOfPayment(payment.id);
    for (const order of orders) {
      void notifyNewOrder(order);
      void tellOrder(order.customerId, order.id, order.number, "order.payment_confirmed");
    }
    logger.info(`Payment ${payment.id} paid (${providerPaymentId}): ${orders.length} order(s) placed`);
  }

  if (outcome === "refund_due") {
    logger.error(`Payment ${payment.id} (${providerPaymentId}) arrived after its checkout lapsed: refund due`);
    void notifyAdmins(
      {
        title: "Refund needed",
        body: `₹${toRupees(payment.amountPaise)} was paid after its checkout lapsed. A refund has been started automatically.`,
        data: { type: "payment.refund_due", paymentId: payment.id },
      },
      `Payment ${payment.id}`,
    );
    // The stock is gone, so the money goes straight back. Failures are kept on the refund and retried.
    await requestRefund({ paymentId: payment.id, reason: REFUND_REASON.PAID_AFTER_EXPIRY }).catch((err) =>
      logger.error(`Refund for late payment ${payment.id} could not be requested`, { event: "refund.request_failed", error: err }),
    );
  }
};

/**
 * @param input Razorpay Checkout's success callback, forwarded by the client.
 *
 * The signature is what makes this trustworthy: it can only be produced with
 * our key secret, for this Razorpay order and this payment.
 */
export const verifyPayment = async (
  customerId: string,
  paymentId: string,
  input: VerifyPaymentInput,
): Promise<CheckoutDto> => {
  const payment = await findCustomerPaymentRef(customerId, paymentId);
  if (!payment) throw ErrorResponse.notFound("Payment not found");

  const genuine =
    input.razorpay_order_id === payment.providerOrderId &&
    isValidPaymentSignature(
      input.razorpay_order_id,
      input.razorpay_payment_id,
      input.razorpay_signature,
    );
  if (!genuine) {
    throw new ErrorResponse(
      "This payment could not be verified",
      400,
      ERROR_CODES.PAYMENT_INVALID,
    );
  }

  await confirmPayment(payment.providerOrderId, input.razorpay_payment_id);
  return loadCheckout(customerId, paymentId);
};

/**
 * Keeps the reason a payment attempt failed, while the payment is still open.
 * The checkout stays open for a retry.
 */
const recordPaymentFailure = async (
  providerOrderId: string,
  reason?: string | null,
): Promise<void> => {
  await Payment.updateOne(
    { providerOrderId, status: PAYMENT_STATUS.CREATED },
    { $set: { failureReason: (reason || "Payment failed").slice(0, 500) } },
  );
};

/**
 * Razorpay's server-to-server report. It is what places an order when the
 * shopper paid but the app never came back to call verify.
 */
export const handleRazorpayWebhook = async (
  rawBody: Buffer,
  signature: string,
): Promise<void> => {
  if (!isValidWebhookSignature(rawBody, signature)) {
    throw new ErrorResponse("Invalid webhook signature", 400, ERROR_CODES.PAYMENT_INVALID);
  }

  const { event, payload } = webhookEventSchema.parse(JSON.parse(rawBody.toString("utf8")));
  // Refund events are about a refund we made (or someone made in the dashboard), not a checkout.
  if (event.startsWith("refund.") && payload.refund?.entity) {
    await handleRefundWebhook(event, payload.refund.entity);
    return;
  }

  const entity = payload.payment?.entity;
  // Not about one of our checkouts.
  if (!entity?.order_id) return;

  switch (event) {
    case "payment.captured":
    case "order.paid":
      await confirmPayment(entity.order_id, entity.id);
      return;
    case "payment.failed":
      await recordPaymentFailure(entity.order_id, entity.error_description);
      return;
    default:
      // Other events are acknowledged, so Razorpay stops retrying them.
      return;
  }
};
