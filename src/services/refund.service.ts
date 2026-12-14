import Order from "../models/Order";
import Payment, { type IPayment } from "../models/Payment";
import Refund, { type IRefund, type RefundEvent } from "../models/Refund";
import { Doc, toRow, transaction } from "../models/db";
import { PAYMENT_STATUS, REFUND_REASON, REFUND_STATUS, type RefundReason } from "../types/payment.types";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import logger from "../utils/logger";
import { toPaise, toRupees } from "../utils/money";
import { tellOrder } from "./customerNotice.service";
import { notifyAdmins } from "./notification.service";
import * as razorpay from "./razorpay.service";

/*
 * Refunds: the one place money goes back to a customer.
 *
 *  - A refund is only ever made against a payment Razorpay captured, never an unpaid one, and never for more
 *    than was paid (counting refunds already made or on their way).
 *  - Asking twice for the same refund returns the first (a unique idempotency key), and Razorpay is sent a
 *    matching X-Refund-Idempotency key, so a retry after a timeout can't pay out twice.
 *  - A refund is `processed` only when Razorpay says so (its webhook, or fetching the refund), never merely
 *    because we asked. Failed requests retry with back-off; after REFUND_MAX_ATTEMPTS an admin is told.
 *  - Every step is kept in the refund's `events`, an audit trail that is never edited.
 */

const int = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
};
const maxAttempts = () => int("REFUND_MAX_ATTEMPTS", 6);
/** 30 s, 1 min, 2 min, ... capped at 30 min. */
const backoffMs = (attempts: number) => Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 30 * 60_000);
/** A refund Razorpay has accepted but not finished is checked on this schedule. */
const staleSeconds = () => int("REFUND_STALE_SECONDS", 120);

const event = (type: string, detail: string | null = null, at = new Date()): RefundEvent => ({ at, type, detail });

type RefundDoc = Doc<IRefund>;

export interface RefundDto {
  id: string;
  paymentId: string;
  orderId?: string;
  /** Rupees, like every amount on the wire. */
  amount: number;
  reason: string;
  status: string;
  failureReason?: string;
  attempts: number;
  providerRefundId?: string;
  requestedBy: string;
  createdAt: Date;
  processedAt?: Date;
  /** The audit trail, oldest first. */
  events: RefundEvent[];
}

export const toRefundDto = (r: IRefund): RefundDto => ({
  id: r.id,
  paymentId: r.paymentId,
  ...(r.orderId ? { orderId: r.orderId } : {}),
  amount: toRupees(r.amountPaise),
  reason: r.reason,
  status: r.status,
  ...(r.failureReason ? { failureReason: r.failureReason } : {}),
  attempts: r.attempts,
  ...(r.providerRefundId ? { providerRefundId: r.providerRefundId } : {}),
  requestedBy: r.requestedBy,
  createdAt: r.createdAt,
  ...(r.processedAt ? { processedAt: r.processedAt } : {}),
  events: r.events,
});

// ---- Asking for a refund ----

export interface RefundRequest {
  paymentId: string;
  /** Refund one order of a multi-shop checkout. Left out, it refunds what is left of the payment. */
  orderId?: string | null;
  /** Less than the whole (an admin's partial refund). Left out, the order's total or what is left. */
  amountPaise?: number;
  reason: RefundReason;
  /** "system", or "admin:<id>". */
  requestedBy?: string;
  /** Lets a caller make several distinct refunds of one payment. Left out, one is derived from the request. */
  idempotencyKey?: string;
}

/** Refunds that count against what can still be refunded: made, on their way, or waiting for a retry. */
const ACTIVE = {
  $or: [
    { status: { $in: [REFUND_STATUS.PENDING, REFUND_STATUS.PROCESSING, REFUND_STATUS.PROCESSED] } },
    { status: REFUND_STATUS.FAILED, nextAttemptAt: { $ne: null } },
  ],
};

const isDuplicateKey = (err: unknown): boolean => (err as { code?: number })?.code === 11000;

/**
 * Records a refund and starts it. Returns the refund as it stands (usually `processing` or `processed`).
 * Throws only for a request that can never be right (unpaid payment, too much); once the refund exists, a
 * Razorpay problem is kept on the refund and retried, not thrown.
 */
export const requestRefund = async (request: RefundRequest): Promise<IRefund> => {
  const payment = await Payment.findOne({ _id: request.paymentId }).lean<Doc<IPayment>>();
  if (!payment) throw ErrorResponse.notFound("Payment not found");

  const refundable: string[] = [PAYMENT_STATUS.PAID, PAYMENT_STATUS.REFUND_DUE];
  if (!payment.providerPaymentId || !refundable.includes(payment.status)) {
    throw new ErrorResponse(
      "Only a payment that was captured can be refunded",
      409,
      ERROR_CODES.REFUND_NOT_ALLOWED,
    );
  }

  let ceilingPaise = payment.amountPaise;
  if (request.orderId) {
    const order = await Order.findOne({ _id: request.orderId, paymentId: payment._id }, { total: 1 }).lean<{ total: number }>();
    if (!order) {
      throw new ErrorResponse("That order was not paid by this payment", 409, ERROR_CODES.REFUND_NOT_ALLOWED);
    }
    ceilingPaise = toPaise(order.total);
  }

  const key =
    `refund:${request.idempotencyKey ?? (request.orderId ? `order:${request.orderId}` : `payment:${payment._id}:${request.amountPaise ?? "rest"}`)}`;

  // Asking again for the same refund returns it, before any amount check that it would now fail.
  const existing = await Refund.findOne({ idempotencyKey: key }).lean<RefundDoc>();
  if (existing) return toRow(existing);

  const active = await Refund.find({ paymentId: payment._id, ...ACTIVE }, { amountPaise: 1 }).lean<{ amountPaise: number }[]>();
  const alreadyPaise = active.reduce((sum, r) => sum + r.amountPaise, 0);
  const amountPaise = request.amountPaise ?? (request.orderId ? ceilingPaise : payment.amountPaise - alreadyPaise);

  if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
    throw new ErrorResponse("Nothing is left to refund on this payment", 409, ERROR_CODES.REFUND_NOT_ALLOWED);
  }
  if (amountPaise > ceilingPaise || alreadyPaise + amountPaise > payment.amountPaise) {
    throw new ErrorResponse("That is more than was paid, counting refunds already made", 409, ERROR_CODES.REFUND_NOT_ALLOWED);
  }

  let created: RefundDoc;
  try {
    created = (
      await Refund.create({
        paymentId: payment._id,
        orderId: request.orderId ?? null,
        providerPaymentId: payment.providerPaymentId,
        amountPaise,
        reason: request.reason,
        requestedBy: request.requestedBy ?? "system",
        idempotencyKey: key,
        events: [event("created", `${request.reason}, ${amountPaise} paise`)],
      })
    ).toObject() as RefundDoc;
  } catch (err) {
    // Two requests for the same refund at once: the second gets the first.
    if (isDuplicateKey(err)) {
      const first = await Refund.findOne({ idempotencyKey: key }).lean<RefundDoc>();
      if (first) return toRow(first);
    }
    throw err;
  }

  await setOrderRefundStatus(created.orderId, created.paymentId, "pending");
  void tellRefund(created, "order.refund_initiated");
  logger.info("Refund requested", { event: "refund.requested", refundId: created._id, paymentId: payment._id, orderId: request.orderId ?? null, reason: request.reason });

  // Start it now; a failure here is kept on the refund and retried by the job.
  await processRefund(created._id).catch((err) =>
    logger.error(`Refund ${created._id} could not be started`, { event: "refund.start_failed", error: err }),
  );
  const current = await Refund.findOne({ _id: created._id }).lean<RefundDoc>();
  return toRow(current ?? created);
};

/**
 * Refunds a rejected, cancelled or unfulfillable order if (and only if) it was paid online. Never throws: the
 * caller's own change has already happened, and a refund that can't start is logged and visible to admins.
 */
export const refundOrder = async (orderId: string, reason: RefundReason): Promise<IRefund | null> => {
  try {
    const order = await Order.findOne({ _id: orderId }, { paymentId: 1 }).lean<{ paymentId: string | null }>();
    if (!order?.paymentId) {
      logger.info(`Order ${orderId} has no online payment: nothing to refund`, { event: "refund.skipped", orderId });
      return null;
    }
    return await requestRefund({ paymentId: order.paymentId, orderId, reason });
  } catch (err) {
    logger.error(`Refund for order ${orderId} could not be requested`, { event: "refund.request_failed", orderId, error: err });
    void notifyAdmins(
      { title: "Refund needs attention", body: `Order ${orderId} could not be refunded automatically.`, data: { type: "refund.request_failed", orderId } },
      `Order ${orderId}`,
    );
    return null;
  }
};

/** Tells the customer about their refund (for the order, or the first order of the payment). */
const tellRefund = async (refund: RefundDoc, event: string): Promise<void> => {
  const order = await Order.findOne(refund.orderId ? { _id: refund.orderId } : { paymentId: refund.paymentId }, { number: 1, customerId: 1 })
    .sort({ number: 1 })
    .lean<{ _id: string; number: number; customerId: string }>();
  if (order) await tellOrder(order.customerId, order._id, order.number, event);
};

// ---- Doing it ----

const setOrderRefundStatus = async (
  orderId: string | null,
  paymentId: string,
  status: "pending" | "processed" | "failed",
  session?: import("mongoose").ClientSession,
): Promise<void> => {
  await Order.updateMany(orderId ? { _id: orderId } : { paymentId }, { $set: { refundStatus: status } }, { session });
};

/**
 * Sends one refund to Razorpay. Claims it first with a guarded update (pending or due-for-retry to
 * `processing`), so two workers never submit the same refund. Returns false if someone else had it.
 */
export const processRefund = async (refundId: string, now = new Date()): Promise<boolean> => {
  const claimed = await Refund.findOneAndUpdate(
    {
      _id: refundId,
      // Pending, or failed with a retry that has come due. A failed refund with no retry scheduled is final
      // until an administrator retries it.
      $or: [
        { status: REFUND_STATUS.PENDING },
        { status: REFUND_STATUS.FAILED, nextAttemptAt: { $ne: null, $lte: now } },
      ],
    },
    {
      $set: { status: REFUND_STATUS.PROCESSING, nextAttemptAt: null },
      $inc: { attempts: 1 },
      $push: { events: event("attempt", null, now) },
    },
    { returnDocument: "after" },
  ).lean<RefundDoc>();
  if (!claimed) return false;

  try {
    const reply = await razorpay.createRefund({
      providerPaymentId: claimed.providerPaymentId,
      amountPaise: claimed.amountPaise,
      receipt: claimed._id,
      idempotencyKey: `rfnd-${claimed._id}-${claimed.cycle}`,
      notes: { refundId: claimed._id, reason: claimed.reason, ...(claimed.orderId ? { orderId: claimed.orderId } : {}) },
    });
    await Refund.updateOne(
      { _id: claimed._id, status: REFUND_STATUS.PROCESSING },
      { $set: { providerRefundId: reply.id }, $push: { events: event("submitted", `${reply.id} ${reply.status}`) } },
    );
    logger.info("Refund submitted", { event: "refund.submitted", refundId: claimed._id, providerRefundId: reply.id, status: reply.status });

    // Razorpay's own word decides, not the fact that we asked.
    if (reply.status === "processed") await markProcessed(claimed._id, reply.id);
    else if (reply.status === "failed") await markFailedFinal(claimed._id, "Razorpay reported the refund failed");
    return true;
  } catch (err) {
    const recoverable = err instanceof razorpay.RazorpayApiError ? err.recoverable : true;
    const reason = (err as Error).message.slice(0, 300);
    if (recoverable && claimed.attempts < maxAttempts()) {
      const next = new Date(now.getTime() + backoffMs(claimed.attempts));
      await Refund.updateOne(
        { _id: claimed._id, status: REFUND_STATUS.PROCESSING },
        {
          $set: { status: REFUND_STATUS.FAILED, failureReason: reason, nextAttemptAt: next },
          $push: { events: event("retry_scheduled", `${reason} (next ${next.toISOString()})`) },
        },
      );
      logger.warn("Refund attempt failed, will retry", { event: "refund.retry", refundId: claimed._id, attempts: claimed.attempts, error: reason });
    } else {
      await markFailedFinal(claimed._id, reason);
    }
    return true;
  }
};

/** Razorpay says the money went back. Idempotent: the second report of the same refund changes nothing. */
export const markProcessed = async (refundId: string, providerRefundId: string): Promise<boolean> => {
  const now = new Date();
  const done = await transaction(async (tx) => {
    const refund = await Refund.findOneAndUpdate(
      { _id: refundId, status: { $ne: REFUND_STATUS.PROCESSED } },
      {
        $set: { status: REFUND_STATUS.PROCESSED, providerRefundId, processedAt: now, failureReason: null, nextAttemptAt: null },
        $push: { events: event("processed", providerRefundId, now) },
      },
      { returnDocument: "after", session: tx },
    ).lean<RefundDoc>();
    if (!refund) return null;

    await Payment.updateOne({ _id: refund.paymentId }, { $inc: { refundedPaise: refund.amountPaise } }, { session: tx });
    const payment = await Payment.findOne({ _id: refund.paymentId }, { amountPaise: 1, refundedPaise: 1 }, { session: tx }).lean<{
      amountPaise: number;
      refundedPaise: number;
    }>();
    if (payment && payment.refundedPaise >= payment.amountPaise) {
      await Payment.updateOne(
        { _id: refund.paymentId, status: { $in: [PAYMENT_STATUS.PAID, PAYMENT_STATUS.REFUND_DUE] } },
        { $set: { status: PAYMENT_STATUS.REFUNDED } },
        { session: tx },
      );
    }
    await setOrderRefundStatus(refund.orderId, refund.paymentId, "processed", tx);
    return refund;
  });
  if (done) {
    void tellRefund(done, "order.refund_processed");
    logger.info("Refund processed", { event: "refund.processed", refundId, paymentId: done.paymentId, orderId: done.orderId });
  }
  return done !== null;
};

/** A refund that will not go through on its own: kept as failed, with no retry, and an admin is told. */
export const markFailedFinal = async (refundId: string, reason: string): Promise<void> => {
  const failed = await Refund.findOneAndUpdate(
    { _id: refundId, status: { $ne: REFUND_STATUS.PROCESSED } },
    {
      $set: { status: REFUND_STATUS.FAILED, failureReason: reason.slice(0, 500), nextAttemptAt: null },
      $push: { events: event("failed", reason.slice(0, 300)) },
    },
    { returnDocument: "after" },
  ).lean<RefundDoc>();
  if (!failed) return;
  await setOrderRefundStatus(failed.orderId, failed.paymentId, "failed");
  logger.error("Refund failed", { event: "refund.failed", refundId, paymentId: failed.paymentId, orderId: failed.orderId, error: reason });
  void notifyAdmins(
    {
      title: "Refund failed",
      body: `₹${toRupees(failed.amountPaise)} could not be refunded (${reason.slice(0, 80)}). Open the refund to retry.`,
      data: { type: "refund.failed", refundId },
    },
    `Refund ${refundId}`,
  );
};

/**
 * An administrator retries a refund that failed for good. If Razorpay itself reported it failed, the retry is a
 * new request (the cycle goes up), because Razorpay answers a repeated key with the first result.
 */
export const retryRefund = async (refundId: string, adminId: string): Promise<IRefund> => {
  const bump = await Refund.findOneAndUpdate(
    { _id: refundId, status: REFUND_STATUS.FAILED, nextAttemptAt: null },
    {
      $set: { nextAttemptAt: new Date(0), failureReason: null },
      $inc: { cycle: 1 },
      $push: { events: event("admin_retry", `admin:${adminId}`) },
    },
    { returnDocument: "after" },
  ).lean<RefundDoc>();
  if (!bump) throw new ErrorResponse("Only a refund that failed for good can be retried", 409, ERROR_CODES.REFUND_NOT_ALLOWED);
  await processRefund(refundId);
  const current = await Refund.findOne({ _id: refundId }).lean<RefundDoc>();
  return toRow(current ?? bump);
};

// ---- Razorpay tells us ----

/** A refund event from Razorpay's webhook. Idempotent: a repeated delivery changes nothing. */
export const handleRefundWebhook = async (
  eventName: string,
  entity: { id: string; receipt?: string | null; status?: string | null },
): Promise<void> => {
  const refund =
    (await Refund.findOne({ providerRefundId: entity.id }).lean<RefundDoc>()) ??
    (entity.receipt ? await Refund.findOne({ _id: entity.receipt }).lean<RefundDoc>() : null);
  if (!refund) {
    // Made by hand in the Razorpay dashboard, or not ours: nothing to reconcile.
    logger.warn(`Razorpay ${eventName} for a refund we did not make`, { event: "refund.unknown_webhook", providerRefundId: entity.id });
    return;
  }

  switch (eventName) {
    case "refund.created":
      await Refund.updateOne(
        { _id: refund._id, providerRefundId: null },
        { $set: { providerRefundId: entity.id }, $push: { events: event("webhook", eventName) } },
      );
      return;
    case "refund.processed":
      await markProcessed(refund._id, entity.id);
      return;
    case "refund.failed":
      await markFailedFinal(refund._id, "Razorpay reported the refund failed");
      return;
    default:
      return;
  }
};

// ---- Keeping up ----

/**
 * Retries refunds that are due, finishes ones Razorpay accepted but never reported, and re-submits ones whose
 * request was lost mid-flight. Idempotent and safe to run on several servers: every step is a guarded update.
 */
export const reconcileRefunds = async (now = new Date()): Promise<{ retried: number; checked: number }> => {
  let retried = 0;
  let checked = 0;

  // 1. Due retries, and requests that never got as far as Razorpay.
  const due = await Refund.find(
    {
      $or: [
        { status: REFUND_STATUS.FAILED, nextAttemptAt: { $lte: now, $ne: null } },
        { status: REFUND_STATUS.PENDING, createdAt: { $lte: new Date(now.getTime() - 30_000) } },
      ],
    },
    { _id: 1 },
  ).limit(50).lean<{ _id: string }[]>();
  for (const r of due) if (await processRefund(r._id, now)) retried += 1;

  // 2. Accepted by Razorpay but not yet finished: ask Razorpay.
  const cutoff = new Date(now.getTime() - staleSeconds() * 1000);
  const inFlight = await Refund.find(
    { status: REFUND_STATUS.PROCESSING, providerRefundId: { $ne: null }, updatedAt: { $lte: cutoff } },
    { providerRefundId: 1 },
  ).limit(50).lean<{ _id: string; providerRefundId: string }[]>();
  for (const r of inFlight) {
    try {
      const rf = await razorpay.fetchRefund(r.providerRefundId);
      checked += 1;
      if (rf.status === "processed") await markProcessed(r._id, rf.id);
      else if (rf.status === "failed") await markFailedFinal(r._id, "Razorpay reported the refund failed");
      else await Refund.updateOne({ _id: r._id }, { $set: { updatedAt: now }, $push: { events: event("reconciled", rf.status, now) } });
    } catch (err) {
      logger.warn(`Could not check refund ${r._id} with Razorpay`, { event: "refund.reconcile_failed", error: (err as Error).message });
    }
  }

  // 3. Claimed but never submitted (the server stopped mid-call): safe to submit again, same idempotency key.
  const lost = await Refund.find(
    { status: REFUND_STATUS.PROCESSING, providerRefundId: null, updatedAt: { $lte: cutoff } },
    { _id: 1 },
  ).limit(50).lean<{ _id: string }[]>();
  for (const r of lost) {
    const reset = await Refund.updateOne(
      { _id: r._id, status: REFUND_STATUS.PROCESSING, providerRefundId: null, updatedAt: { $lte: cutoff } },
      { $set: { status: REFUND_STATUS.FAILED, nextAttemptAt: now }, $push: { events: event("recovered", "request lost mid-flight", now) } },
    );
    if (reset.matchedCount > 0 && (await processRefund(r._id, now))) retried += 1;
  }

  return { retried, checked };
};

/** Runs `reconcileRefunds` on a timer. The timer doesn't keep the process alive. */
export const startRefundSweeper = (everyMs = 60_000): NodeJS.Timeout => {
  const timer = setInterval(() => {
    reconcileRefunds().catch((err) => logger.error("Reconciling refunds failed", { event: "refund.sweep_failed", error: err }));
  }, everyMs);
  timer.unref();
  return timer;
};

// ---- Reading ----

export const listRefunds = async (filter: { status?: string; paymentId?: string; orderId?: string }, limit = 50): Promise<RefundDto[]> => {
  const docs = await Refund.find({
    ...(filter.status ? { status: filter.status } : {}),
    ...(filter.paymentId ? { paymentId: filter.paymentId } : {}),
    ...(filter.orderId ? { orderId: filter.orderId } : {}),
  })
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 200))
    .lean<RefundDoc[]>();
  return docs.map((d) => toRefundDto(toRow(d)));
};

export const getRefund = async (refundId: string): Promise<RefundDto> => {
  const doc = await Refund.findOne({ _id: refundId }).lean<RefundDoc>();
  if (!doc) throw ErrorResponse.notFound("Refund not found");
  return toRefundDto(toRow(doc));
};

export { REFUND_REASON };
