import Order from "../models/Order";
import { ORDER_STATUS } from "../types/order.types";
import { REFUND_REASON } from "../types/payment.types";
import logger from "../utils/logger";
import { tellOrder } from "./customerNotice.service";
import { notifyAdmins, notifyMerchant } from "./notification.service";
import { assertTransition } from "./orderTransitions";
import { refundOrder } from "./refund.service";

/*
 * Merchant deadlines. A paid order must not sit untouched: the customer has paid and is waiting.
 *
 *   placed ──(MERCHANT_ACCEPT_SECONDS)──> acceptance expired: shop, admins and customer are told, once
 *          ──(MERCHANT_AUTO_CANCEL_SECONDS)──> ended and refunded      (set 0 to only escalate, never cancel)
 *   accepted | packing ──(MERCHANT_PREP_MINUTES)──> delayed: shop, admins and customer are told, once;
 *                                                  the order is NOT cancelled (it is paid and in hand)
 *
 * Every step is a guarded update, so the sweep is idempotent and safe on several servers.
 *
 * BUSINESS DECISION NEEDED: the defaults (2 min to accept, cancel + refund after 10 min, 30 min to prepare) are
 * proposals. Change them in the environment, not in code.
 */

const int = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
};
export const acceptSeconds = () => int("MERCHANT_ACCEPT_SECONDS", 120) || 120;
/** 0 turns automatic cancellation off: the order is only escalated. */
export const autoCancelSeconds = () => int("MERCHANT_AUTO_CANCEL_SECONDS", 600);
export const prepMinutes = () => int("MERCHANT_PREP_MINUTES", 30) || 30;

const ago = (now: Date, seconds: number) => new Date(now.getTime() - seconds * 1000);

interface Waiting {
  _id: string;
  number: number;
  merchantId: string | null;
  customerId: string;
}
const FIELDS = { number: 1, merchantId: 1, customerId: 1 };

/** Tells the shop and admins in words made here, and the customer in the standard words for the event. */
const tell = async (o: Waiting, merchant: string | null, admin: string, type: string) => {
  if (merchant && o.merchantId) {
    void notifyMerchant(o.merchantId, { title: `Order #${o.number}`, body: merchant, data: { type, orderId: o._id } }, `Order ${o.number}`);
  }
  await tellOrder(o.customerId, o._id, o.number, type);
  void notifyAdmins({ title: `Order #${o.number}`, body: admin, data: { type, orderId: o._id } }, `Order ${o.number}`);
};

export interface FulfilmentResult {
  acceptanceExpired: number;
  cancelled: number;
  delayed: number;
}

export const sweepFulfilment = async (now = new Date()): Promise<FulfilmentResult> => {
  const result: FulfilmentResult = { acceptanceExpired: 0, cancelled: 0, delayed: 0 };

  // 1. The shop hasn't accepted in time: say so, once.
  const unanswered = await Order.find(
    { status: ORDER_STATUS.PLACED, placedAt: { $lte: ago(now, acceptSeconds()) }, acceptanceExpiredAt: null },
    FIELDS,
  ).limit(100).lean<Waiting[]>();
  for (const o of unanswered) {
    const marked = await Order.updateOne(
      { _id: o._id, status: ORDER_STATUS.PLACED, acceptanceExpiredAt: null },
      { $set: { acceptanceExpiredAt: now } },
    );
    if (marked.matchedCount === 0) continue;
    result.acceptanceExpired += 1;
    logger.warn("Merchant acceptance deadline passed", { event: "order.acceptance_expired", orderId: o._id, merchantId: o.merchantId });
    await tell(o, "Accept this order now: the customer is waiting.", `The shop has not accepted order #${o.number}.`, "order.acceptance_expired");
  }

  // 2. Still nothing after the longer limit: end it and send the money back.
  const cancelAfter = autoCancelSeconds();
  if (cancelAfter > 0) {
    const stale = await Order.find({ status: ORDER_STATUS.PLACED, placedAt: { $lte: ago(now, cancelAfter) } }, FIELDS)
      .limit(100)
      .lean<Waiting[]>();
    for (const o of stale) {
      assertTransition(ORDER_STATUS.PLACED, ORDER_STATUS.REJECTED, "system", o._id);
      const ended = await Order.updateOne(
        { _id: o._id, status: ORDER_STATUS.PLACED },
        { $set: { status: ORDER_STATUS.REJECTED, cancelReason: "merchant_timeout" } },
      );
      if (ended.matchedCount === 0) continue;
      result.cancelled += 1;
      logger.warn("Order cancelled: shop never accepted", { event: "order.cancelled_timeout", orderId: o._id, merchantId: o.merchantId });
      await refundOrder(o._id, REFUND_REASON.MERCHANT_TIMEOUT);
      await tell(o, `Order #${o.number} was cancelled because it wasn't accepted.`, `Order #${o.number} was cancelled after the shop never accepted it; refund started.`, "order.cancelled_timeout");
    }
  }

  // 3. Accepted but not ready in time: escalate, never silently cancel.
  const slow = await Order.find(
    {
      status: { $in: [ORDER_STATUS.ACCEPTED, ORDER_STATUS.PACKING] },
      acceptedAt: { $lte: ago(now, prepMinutes() * 60) },
      prepDelayNotifiedAt: null,
    },
    FIELDS,
  ).limit(100).lean<Waiting[]>();
  for (const o of slow) {
    const marked = await Order.updateOne(
      { _id: o._id, status: { $in: [ORDER_STATUS.ACCEPTED, ORDER_STATUS.PACKING] }, prepDelayNotifiedAt: null },
      { $set: { prepDelayNotifiedAt: now } },
    );
    if (marked.matchedCount === 0) continue;
    result.delayed += 1;
    logger.warn("Merchant preparation deadline passed", { event: "order.prep_delayed", orderId: o._id, merchantId: o.merchantId });
    await tell(o, `Order #${o.number} is taking too long. Mark it ready when it is packed.`, `Order #${o.number} is past its preparation deadline.`, "order.prep_delayed");
  }

  return result;
};

/** Runs `sweepFulfilment` every 30 s. The timer doesn't keep the process alive. */
export const startFulfilmentSweeper = (everyMs = 30_000): NodeJS.Timeout => {
  const timer = setInterval(() => {
    sweepFulfilment().catch((err) => logger.error("Fulfilment sweep failed", { event: "fulfilment.sweep_failed", error: err }));
  }, everyMs);
  timer.unref();
  return timer;
};
