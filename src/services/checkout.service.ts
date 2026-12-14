import { randomUUID } from "node:crypto";

import { Db, Doc, toRow, transaction } from "../models/db";
import Payment, { type IPayment } from "../models/Payment";
import { DRIVER_PAYOUT_RUPEES, ORDER_STATUS } from "../types/order.types";
import {
  CHECKOUT_HOLD_MINUTES,
  MIN_PAYMENT_PAISE,
  ONLINE_PAYMENT_METHOD,
  PAYMENT_STATUS,
  PaymentStatus,
} from "../types/payment.types";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import logger from "../utils/logger";
import { toRupees } from "../utils/money";
import type { CheckoutInput } from "../validators/cart.validator";
import { PricedLine, loadPricedCart } from "./cart.service";
import { findCustomerAddress } from "./customer.service";
import { returnListingStock, takeListingStock } from "./listing.service";
import {
  createOrders,
  findItemsOfPayment,
  findOrdersOfPayment,
  moveOrdersOfPayment,
  NewOrder,
  OrderDto,
  OrderWithDetails,
  toOrderDto,
} from "./order.service";
import { returnProductStock, takeProductStock } from "./product.service";
import { createRazorpayOrder, razorpayKeyId } from "./razorpay.service";

// ---- Payment queries ----

/*
 * Payments: one per checkout, covering an order per shop.
 * `providerOrderId` is the Razorpay order it is paid against.
 *
 * Status moves only forward, and every move is a guarded update (the filter
 * holds `status: <from>`), so two writers racing on one payment can't both
 * win:
 *
 *   created -> paid | cancelled | expired
 *   cancelled | expired -> refund_due   (the money arrived after it lapsed)
 */

export type PaymentWithOrders = IPayment & { orders: OrderWithDetails[] };

/** A new payment, with the orders it covers. Its id is chosen by the caller. */
type NewPayment = Pick<
  IPayment,
  "id" | "customerId" | "providerOrderId" | "amountPaise" | "expiresAt"
> & {
  idempotencyKey?: string | null;
  orders: Omit<NewOrder, "paymentId">[];
};

const withOrders = async (payment: IPayment | null, db?: Db): Promise<PaymentWithOrders | null> =>
  payment && { ...payment, orders: await findOrdersOfPayment(payment.id, db) };

/** A payment with the orders it covers, written together (inside the caller's transaction). */
const createPaymentWithOrders = async (
  { id, orders, ...payment }: NewPayment,
  db?: Db,
): Promise<PaymentWithOrders> => {
  const [doc] = await Payment.create([{ _id: id, ...payment }], { session: db });
  const created = await createOrders(
    orders.map((o) => ({ ...o, paymentId: id })),
    db,
  );
  return { ...toRow(doc.toObject<Doc<IPayment>>()), orders: created };
};

/** One of this customer's payments. Someone else's is simply not found. */
const findCustomerPayment = async (
  customerId: string,
  paymentId: string,
): Promise<PaymentWithOrders | null> => {
  const doc = await Payment.findOne({ _id: paymentId, customerId }).lean<Doc<IPayment>>();
  return withOrders(doc && toRow(doc));
};

/** The same lookup, without the orders, for a check before a write. */
export const findCustomerPaymentRef = async (
  customerId: string,
  paymentId: string,
): Promise<{ id: string; providerOrderId: string } | null> => {
  const doc = await Payment.findOne(
    { _id: paymentId, customerId },
    { providerOrderId: 1 },
  ).lean<{ _id: string; providerOrderId: string }>();
  return doc && toRow(doc);
};

const findPaymentByKey = async (
  customerId: string,
  idempotencyKey: string,
): Promise<PaymentWithOrders | null> => {
  const doc = await Payment.findOne({ customerId, idempotencyKey }).lean<Doc<IPayment>>();
  return withOrders(doc && toRow(doc));
};

/**
 * This customer's open (unpaid) payments, except one started with
 * `exceptKey`: the request retrying that one must not cancel it.
 */
const findOpenPaymentIds = async (
  customerId: string,
  exceptKey?: string,
  db?: Db,
): Promise<string[]> =>
  Payment.distinct("_id", {
    customerId,
    status: PAYMENT_STATUS.CREATED,
    // $ne also matches payments with no key at all, as it should.
    ...(exceptKey ? { idempotencyKey: { $ne: exceptKey } } : {}),
  }).session(db ?? null);

/** Open payments past their hold, oldest first. */
const findExpiredPaymentIds = async (now: Date, limit: number): Promise<string[]> =>
  (
    await Payment.find({ status: PAYMENT_STATUS.CREATED, expiresAt: { $lt: now } }, { _id: 1 })
      .sort({ expiresAt: 1 })
      .limit(limit)
      .lean<{ _id: string }[]>()
  ).map((p) => p._id);

// ---- Status moves (each true only for the writer that made it) ----

/** created -> cancelled | expired. */
const closeOpenPayment = async (
  paymentId: string,
  status: typeof PAYMENT_STATUS.CANCELLED | typeof PAYMENT_STATUS.EXPIRED,
  db?: Db,
): Promise<boolean> => {
  const { matchedCount } = await Payment.updateOne(
    { _id: paymentId, status: PAYMENT_STATUS.CREATED },
    { $set: { status } },
    { session: db },
  );
  return matchedCount === 1;
};

// ---- Checkout ----

const SWEEP_BATCH = 50;

export interface PaymentDto {
  id: string;
  status: PaymentStatus;
  /** Rupees, like every other amount on the wire. */
  amount: number;
  currency: string;
  /** The stock is held until then. */
  expiresAt: Date;
  paidAt?: Date;
  /** Why the last attempt failed. The customer may retry until expiresAt. */
  failureReason?: string;
  /**
   * What the client opens Razorpay Checkout with (`key`, `order_id`,
   * `amount` in paise). Present only while the checkout can still be paid.
   */
  razorpay?: { keyId: string; orderId: string; amount: number; currency: string };
}

/** A checkout: one payment, and an order per shop it covers. */
export interface CheckoutDto {
  payment: PaymentDto;
  orders: OrderDto[];
}

const PAYMENT_STATUS_VALUES = Object.values(PAYMENT_STATUS);

/** Narrows the stored string. The schema's enum allows only these. */
const toPaymentStatus = (value: string): PaymentStatus => {
  const status = PAYMENT_STATUS_VALUES.find((s) => s === value);
  if (!status) throw new Error(`Unknown payment status "${value}"`);
  return status;
};

export const toCheckoutDto = (payment: PaymentWithOrders): CheckoutDto => ({
  payment: {
    id: payment.id,
    status: toPaymentStatus(payment.status),
    amount: toRupees(payment.amountPaise),
    currency: payment.currency,
    expiresAt: payment.expiresAt,
    ...(payment.paidAt ? { paidAt: payment.paidAt } : {}),
    ...(payment.failureReason ? { failureReason: payment.failureReason } : {}),
    ...(payment.status === PAYMENT_STATUS.CREATED
      ? {
          razorpay: {
            keyId: razorpayKeyId(),
            orderId: payment.providerOrderId,
            amount: payment.amountPaise,
            currency: payment.currency,
          },
        }
      : {}),
  },
  orders: payment.orders.map(toOrderDto),
});

/** One of this customer's checkouts. Someone else's is simply not found. */
export const loadCheckout = async (
  customerId: string,
  paymentId: string,
): Promise<CheckoutDto> => {
  const payment = await findCustomerPayment(customerId, paymentId);
  if (!payment) throw ErrorResponse.notFound("Payment not found");
  return toCheckoutDto(payment);
};

// ---- Holding and returning stock ----

/**
 * Takes each line's quantity off the shelf until the checkout is paid or
 * lapses. Each take is one atomic update guarded by `stockCount >= quantity`,
 * so two checkouts can never both take the last one: the loser gets
 * OUT_OF_STOCK (or, when their transactions collide, is re-run and then does).
 */
const holdStock = async (tx: Db, lines: PricedLine[]): Promise<void> => {
  // Bounded by MAX_CART_LINES. Sequential on purpose: a transaction runs one
  // query at a time.
  for (const l of lines) {
    const slot = { productRef: l.product.id, variantId: l.variant?.variantId };
    const taken = l.merchantId
      ? await takeListingStock({ ...slot, merchantId: l.merchantId }, l.line.quantity, tx)
      : await takeProductStock(slot, l.line.quantity, tx);
    if (!taken) {
      throw ErrorResponse.outOfStock(`${l.name} just sold out. Review your cart.`);
    }
  }
};

/**
 * Ends an unpaid checkout: the payment becomes `status`, its orders
 * `cancelled`, and its stock goes back.
 *
 * Claimed with a guarded update, so a payment landing at the same moment (or
 * another server's sweep) can't also win. Returns false if the checkout was
 * no longer open.
 */
const releaseCheckout = async (
  tx: Db,
  paymentId: string,
  status: typeof PAYMENT_STATUS.CANCELLED | typeof PAYMENT_STATUS.EXPIRED,
): Promise<boolean> => {
  if (!(await closeOpenPayment(paymentId, status, tx))) return false;

  // Back to whoever it was taken from: a shop's listing, or Local Mart.
  for (const { merchantId, ...item } of await findItemsOfPayment(paymentId, tx)) {
    if (merchantId) {
      await returnListingStock({ ...item, merchantId }, tx);
    } else {
      await returnProductStock(item, tx);
    }
  }
  await moveOrdersOfPayment(
    paymentId,
    ORDER_STATUS.AWAITING_PAYMENT,
    ORDER_STATUS.CANCELLED,
    tx,
  );
  return true;
};

/**
 * One open checkout per customer: starting another hands the first one's
 * stock back rather than holding both. A request retried with the same
 * Idempotency-Key leaves the checkout it is retrying alone.
 */
const releaseOpenCheckouts = async (
  tx: Db,
  customerId: string,
  idempotencyKey?: string,
): Promise<void> => {
  for (const id of await findOpenPaymentIds(customerId, idempotencyKey, tx)) {
    await releaseCheckout(tx, id, PAYMENT_STATUS.CANCELLED);
  }
};

// ---- Checkout ----

/**
 * One order per seller, so each shop sees and fulfils only its own items and
 * a driver collects from one place. Local Mart's own stock shares one order
 * that only an admin sees.
 */
const groupByShop = (lines: PricedLine[]): [string | null, PricedLine[]][] => {
  const groups = new Map<string | null, PricedLine[]>();
  for (const l of lines) {
    const key = l.merchantId;
    groups.set(key, [...(groups.get(key) ?? []), l]);
  }
  return [...groups.entries()];
};

const sumPaise = (lines: PricedLine[]): number =>
  lines.reduce((sum, l) => sum + l.unitPaise * l.line.quantity, 0);

/**
 * Turns the cart into orders awaiting payment, holds their stock, and opens
 * a Razorpay order for the total.
 *
 * Prices come from the live products, never the client: a tampered request
 * can pick what it buys, not what it pays. The cart is emptied only once the
 * payment lands, so a shopper who backs out still has it.
 *
 * With an Idempotency-Key, a retried request returns the checkout the first
 * one made (`replayed`) instead of holding the stock twice. Two requests with
 * the same key at the same moment: one wins, the other fails on the unique
 * key and gets 409 (its transaction rolls back, so nothing is held twice),
 * and a later retry returns the winner's checkout.
 */
export const checkout = async (
  customerId: string,
  input: CheckoutInput,
  idempotencyKey?: string,
): Promise<{ checkout: CheckoutDto; replayed: boolean }> => {
  if (idempotencyKey) {
    const previous = await findPaymentByKey(customerId, idempotencyKey);
    if (previous) return { checkout: toCheckoutDto(previous), replayed: true };
  }

  // Released before pricing, so the cart is checked against the stock the
  // customer could really buy, including what their open checkout held.
  await transaction((tx) => releaseOpenCheckouts(tx, customerId, idempotencyKey));

  const [lines, address] = await Promise.all([
    loadPricedCart(customerId),
    findCustomerAddress(customerId, input.addressId),
  ]);
  if (!address) throw ErrorResponse.validation("That address doesn't belong to this account");
  // A typed address is not a place: the driver's trip and the nearest-shop choice need the pinned door. With
  // REQUIRE_PINNED_ADDRESS=true (recommended in production) an unpinned address can't be checked out; the app
  // asks the customer to pin it. Left off, the order still goes ahead with the typed address only.
  if (process.env.REQUIRE_PINNED_ADDRESS === "true" && !address.location) {
    throw new ErrorResponse(
      "Pin your delivery location on the map so the delivery partner can find your door.",
      409,
      ERROR_CODES.ADDRESS_NOT_PINNED,
    );
  }
  if (lines.length === 0) throw ErrorResponse.validation("Your cart is empty");

  const blocked = lines.filter((l) => l.problem);
  if (blocked.length > 0) {
    throw ErrorResponse.invalidState(
      `${blocked[0].name}: ${blocked[0].problem}. Review your cart.`,
      blocked.map((l) => ({
        itemId: l.line.id,
        productId: l.product.productId,
        problem: l.problem,
      })),
    );
  }

  const amountPaise = sumPaise(lines);
  if (amountPaise < MIN_PAYMENT_PAISE) {
    throw ErrorResponse.validation("The order total must be at least ₹1");
  }

  // Made before the transaction because it is an outside call. If the hold
  // below fails, the unpaid Razorpay order left behind costs nothing.
  const paymentId = randomUUID();
  const providerOrder = await createRazorpayOrder({
    amountPaise,
    receipt: paymentId,
    notes: { paymentId, customerId },
  });

  const payment = await transaction(
    async (tx) => {
      // Again under the transaction, for a second checkout racing this one.
      await releaseOpenCheckouts(tx, customerId, idempotencyKey);
      await holdStock(tx, lines);

      return createPaymentWithOrders(
        {
          id: paymentId,
          customerId,
          providerOrderId: providerOrder.id,
          amountPaise,
          idempotencyKey,
          expiresAt: new Date(Date.now() + CHECKOUT_HOLD_MINUTES * 60_000),
          orders: groupByShop(lines).map(([merchantId, shopLines]) => ({
            customerId,
            merchantId,
            status: ORDER_STATUS.AWAITING_PAYMENT,
            paymentMethod: ONLINE_PAYMENT_METHOD,
            // A snapshot: the saved address may change after the order.
            addressLabel: address.label,
            addressLine1: address.line1,
            addressCity: address.city,
            addressState: address.state,
            addressPincode: address.pincode,
            addressLocation: address.location ?? null,
            total: toRupees(sumPaise(shopLines)),
            driverPayout: DRIVER_PAYOUT_RUPEES,
            items: shopLines.map((l) => ({
              productId: l.product.productId,
              variantId: l.line.variantId || null,
              name: l.name,
              price: toRupees(l.unitPaise),
              quantity: l.line.quantity,
              merchantId: l.merchantId,
            })),
          })),
        },
        tx,
      );
    },
  );
  logger.info(
    `Checkout ${payment.id}: ${payment.orders.length} order(s), ${amountPaise} paise, customer ${customerId}`,
  );
  return { checkout: toCheckoutDto(payment), replayed: false };
};

/** The customer backs out of an unpaid checkout. Its stock goes back. */
export const cancelCheckout = async (
  customerId: string,
  paymentId: string,
): Promise<CheckoutDto> => {
  const payment = await findCustomerPaymentRef(customerId, paymentId);
  if (!payment) throw ErrorResponse.notFound("Payment not found");

  const released = await transaction((tx) =>
    releaseCheckout(tx, payment.id, PAYMENT_STATUS.CANCELLED),
  );
  const current = await loadCheckout(customerId, paymentId);
  if (!released) {
    throw ErrorResponse.invalidState(`This checkout is already ${current.payment.status}`);
  }

  logger.info(`Checkout ${paymentId} cancelled by customer ${customerId}`);
  return current;
};

// ---- Expiry ----

/**
 * Releases checkouts nobody paid for in time. Each in its own transaction,
 * so one lapsed checkout that fails to release never holds up the rest.
 */
export const releaseExpiredCheckouts = async (
  now = new Date(),
  /**
   * Asked before each release; false skips that checkout this time. The payment sweeper uses it to check with
   * Razorpay first, so a checkout that was in fact paid is never released.
   */
  canRelease: (paymentId: string) => Promise<boolean> = async () => true,
): Promise<number> => {
  const due = await findExpiredPaymentIds(now, SWEEP_BATCH);

  let released = 0;
  for (const id of due) {
    if (!(await canRelease(id))) continue;
    const done = await transaction((tx) =>
      releaseCheckout(tx, id, PAYMENT_STATUS.EXPIRED),
    );
    if (done) released += 1;
  }
  return released;
};

/**
 * Sweeps expired checkouts every minute. Safe with several server instances:
 * each release is claimed with a guarded update, so only one of them wins.
 */
export const startCheckoutSweeper = (everyMs = 60_000): NodeJS.Timeout => {
  const sweep = async (): Promise<void> => {
    try {
      const released = await releaseExpiredCheckouts();
      if (released > 0) logger.info(`Released ${released} expired checkout(s)`);
    } catch (err) {
      // A background job: log it and try again next tick, never take the
      // server down.
      logger.error("Releasing expired checkouts failed", { error: err });
    }
  };

  const timer = setInterval(() => void sweep(), everyMs);
  // Never the reason the process stays alive.
  timer.unref();
  return timer;
};
