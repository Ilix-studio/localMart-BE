import * as cartModel from "../models/cart.model";
import { transaction } from "../models/db";
import * as orderModel from "../models/order.model";
import * as paymentModel from "../models/payment.model";
import { ORDER_STATUS } from "../types/order.types";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import logger from "../utils/logger";
import { toRupees } from "../utils/money";
import {
  VerifyPaymentInput,
  webhookEventSchema,
} from "../validators/payment.validator";
import { CheckoutDto, loadCheckout } from "./checkout.service";
import { notifyAdmins, notifyNewOrder } from "./notification.service";
import {
  isValidPaymentSignature,
  isValidWebhookSignature,
} from "./razorpay.service";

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
const confirmPayment = async (
  providerOrderId: string,
  providerPaymentId: string,
): Promise<void> => {
  const payment = await paymentModel.findByProviderOrderId(providerOrderId);
  if (!payment) {
    logger.warn(`Razorpay payment ${providerPaymentId} is for unknown order ${providerOrderId}`);
    return;
  }

  const outcome = await transaction(async (tx): Promise<Outcome> => {
    const paidAt = new Date();

    if (await paymentModel.markPaid(payment.id, providerPaymentId, paidAt, tx)) {
      await orderModel.moveOrdersOfPayment(
        payment.id,
        ORDER_STATUS.AWAITING_PAYMENT,
        ORDER_STATUS.PLACED,
        tx,
      );
      const bought = await orderModel.findItemsOfPayment(payment.id, tx);
      await cartModel.removeBoughtLines(payment.customerId, bought, tx);
      return "placed";
    }

    return (await paymentModel.markRefundDue(payment.id, providerPaymentId, paidAt, tx))
      ? "refund_due"
      : "unchanged";
  });

  // Pushes go after the commit and never fail the payment.
  if (outcome === "placed") {
    const orders = await orderModel.findOrdersOfPayment(payment.id);
    for (const order of orders) void notifyNewOrder(order);
    logger.info(`Payment ${payment.id} paid (${providerPaymentId}): ${orders.length} order(s) placed`);
  }

  if (outcome === "refund_due") {
    logger.error(`Payment ${payment.id} (${providerPaymentId}) arrived after its checkout lapsed: refund due`);
    void notifyAdmins(
      {
        title: "Refund needed",
        body: `₹${toRupees(payment.amountPaise)} was paid after its checkout lapsed. Refund ${providerPaymentId} in Razorpay.`,
        data: { type: "payment.refund_due", paymentId: payment.id },
      },
      `Payment ${payment.id}`,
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
  const payment = await paymentModel.findRefForCustomer(customerId, paymentId);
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

/** Keeps the reason a payment attempt failed. The checkout stays open for a retry. */
const recordPaymentFailure = async (
  providerOrderId: string,
  reason?: string | null,
): Promise<void> => {
  await paymentModel.recordFailure(providerOrderId, (reason || "Payment failed").slice(0, 500));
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
