import Payment from "../models/Payment";
import { PAYMENT_STATUS } from "../types/payment.types";
import logger from "../utils/logger";
import { releaseExpiredCheckouts } from "./checkout.service";
import { confirmPayment } from "./payment.service";
import * as razorpay from "./razorpay.service";

/*
 * Payment reconciliation. The customer's app and Razorpay's webhook are the two ways a payment is confirmed,
 * and either can fail (no signal after paying; a webhook that can't reach a developer machine). This asks
 * Razorpay directly, so a payment that was captured is confirmed anyway, and a checkout is never released
 * (its stock returned, its payment closed) while Razorpay may still have taken the money.
 */

/** Open checkouts are first checked this long after they start (a normal payment confirms itself sooner). */
const FIRST_CHECK_AFTER_MS = 90_000;
/** And then no more often than this per checkout. */
const RECHECK_EVERY_MS = 120_000;
const BATCH = 50;

export type ReconcileResult = "confirmed" | "open";

/**
 * Asks Razorpay whether an open checkout was paid. If a payment on its Razorpay order is captured, confirms
 * it exactly as the webhook would (idempotent). Throws if Razorpay can't be asked: callers treat that as
 * "unknown", never as "unpaid".
 */
export const reconcilePayment = async (paymentId: string, now = new Date()): Promise<ReconcileResult> => {
  const payment = await Payment.findOne({ _id: paymentId, status: PAYMENT_STATUS.CREATED }, { providerOrderId: 1 }).lean<{
    providerOrderId: string;
  }>();
  if (!payment) return "confirmed"; // not open any more: the webhook or the app got there first

  const items = await razorpay.fetchOrderPayments(payment.providerOrderId);
  await Payment.updateOne({ _id: paymentId }, { $set: { reconciledAt: now } });

  const captured = items.find((p) => p.status === "captured");
  if (!captured) return "open";

  logger.warn("Payment captured at Razorpay but not confirmed by the app or webhook; confirming", {
    event: "payment.reconciled",
    paymentId,
  });
  await confirmPayment(payment.providerOrderId, captured.id);
  return "confirmed";
};

/** Checks the open checkouts that are due a look. Returns how many turned out to be paid. */
export const reconcileOpenPayments = async (now = new Date()): Promise<number> => {
  const due = await Payment.find(
    {
      status: PAYMENT_STATUS.CREATED,
      createdAt: { $lte: new Date(now.getTime() - FIRST_CHECK_AFTER_MS) },
      $or: [{ reconciledAt: null }, { reconciledAt: { $lte: new Date(now.getTime() - RECHECK_EVERY_MS) } }],
    },
    { _id: 1 },
  )
    .sort({ createdAt: 1 })
    .limit(BATCH)
    .lean<{ _id: string }[]>();

  let confirmed = 0;
  for (const p of due) {
    try {
      if ((await reconcilePayment(p._id, now)) === "confirmed") confirmed += 1;
    } catch (err) {
      // Razorpay unreachable: leave it, try next time.
      logger.warn(`Could not reconcile payment ${p._id}`, { event: "payment.reconcile_failed", error: (err as Error).message });
    }
  }
  return confirmed;
};

/**
 * One sweep: reconcile what is due, then release the checkouts whose hold has run out, except any that Razorpay
 * can't confirm as unpaid. Idempotent and safe on several servers.
 */
export const sweepPayments = async (now = new Date()): Promise<{ confirmed: number; released: number }> => {
  const confirmed = await reconcileOpenPayments(now);
  const released = await releaseExpiredCheckouts(now, async (paymentId) => {
    try {
      return (await reconcilePayment(paymentId, now)) === "open";
    } catch (err) {
      // Can't tell whether it was paid: keep the hold rather than risk releasing a paid checkout.
      logger.warn(`Keeping checkout ${paymentId}: could not confirm with Razorpay that it is unpaid`, {
        event: "payment.release_deferred",
        error: (err as Error).message,
      });
      return false;
    }
  });
  return { confirmed, released };
};

/** Runs `sweepPayments` every minute. The timer doesn't keep the process alive. */
export const startPaymentSweeper = (everyMs = 60_000): NodeJS.Timeout => {
  const timer = setInterval(() => {
    sweepPayments()
      .then(({ confirmed, released }) => {
        if (confirmed > 0) logger.info(`Confirmed ${confirmed} payment(s) the app and webhook missed`);
        if (released > 0) logger.info(`Released ${released} expired checkout(s)`);
      })
      .catch((err) => logger.error("Payment sweep failed", { event: "payment.sweep_failed", error: err }));
  }, everyMs);
  timer.unref();
  return timer;
};
