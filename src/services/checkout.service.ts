import { randomUUID } from "node:crypto";

import * as addressModel from "../models/address.model";
import { Db, transaction } from "../models/db";
import * as listingModel from "../models/listing.model";
import * as orderModel from "../models/order.model";
import * as paymentModel from "../models/payment.model";
import type { PaymentWithOrders } from "../models/payment.model";
import * as productModel from "../models/product.model";
import { DRIVER_PAYOUT_RUPEES, ORDER_STATUS } from "../types/order.types";
import {
  CHECKOUT_HOLD_MINUTES,
  MIN_PAYMENT_PAISE,
  ONLINE_PAYMENT_METHOD,
  PAYMENT_STATUS,
  PaymentStatus,
} from "../types/payment.types";
import ErrorResponse from "../utils/errorResponse";
import logger from "../utils/logger";
import { toRupeeDecimal, toRupees } from "../utils/money";
import type { CheckoutInput } from "../validators/cart.validator";
import { PricedLine, loadPricedCart } from "./cart.service";
import { OrderDto, toOrderDto } from "./order.service";
import { createRazorpayOrder, razorpayKeyId } from "./razorpay.service";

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

/** Narrows the stored string. The column's CHECK constraint allows only these. */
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
  const payment = await paymentModel.findForCustomer(customerId, paymentId);
  if (!payment) throw ErrorResponse.notFound("Payment not found");
  return toCheckoutDto(payment);
};

// ---- Holding and returning stock ----

/** A fixed lock order, so two checkouts sharing products can't deadlock. */
const lockKey = (l: PricedLine): string =>
  `${l.product.id}:${l.line.variantId}:${l.line.sellerId}`;

/**
 * Takes each line's quantity off the shelf until the checkout is paid or
 * lapses. Guarded in SQL (`stockCount >= quantity`), so two checkouts can
 * never both take the last one: the loser gets OUT_OF_STOCK.
 */
const holdStock = async (tx: Db, lines: PricedLine[]): Promise<void> => {
  const ordered = [...lines].sort((a, b) => lockKey(a).localeCompare(lockKey(b)));

  // Bounded by MAX_CART_LINES. Sequential on purpose: one transaction, one
  // connection, and the lock order above only holds if the writes keep it.
  for (const l of ordered) {
    const slot = { productRef: l.product.id, variantId: l.variant?.variantId };
    const taken = l.merchantId
      ? await listingModel.takeStock({ ...slot, merchantId: l.merchantId }, l.line.quantity, tx)
      : await productModel.takeStock(slot, l.line.quantity, tx);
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
  if (!(await paymentModel.closeOpen(paymentId, status, tx))) return false;

  // Back to whoever it was taken from: a shop's listing, or Local Mart.
  for (const { merchantId, ...item } of await orderModel.findItemsOfPayment(paymentId, tx)) {
    if (merchantId) {
      await listingModel.returnStock({ ...item, merchantId }, tx);
    } else {
      await productModel.returnStock(item, tx);
    }
  }
  await orderModel.moveOrdersOfPayment(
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
  for (const id of await paymentModel.findOpenIds(customerId, idempotencyKey, tx)) {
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
    const previous = await paymentModel.findByIdempotencyKey(customerId, idempotencyKey);
    if (previous) return { checkout: toCheckoutDto(previous), replayed: true };
  }

  // Released before pricing, so the cart is checked against the stock the
  // customer could really buy, including what their open checkout held.
  await transaction((tx) => releaseOpenCheckouts(tx, customerId, idempotencyKey));

  const [lines, address] = await Promise.all([
    loadPricedCart(customerId),
    addressModel.findForCustomer(customerId, input.addressId),
  ]);
  if (!address) throw ErrorResponse.validation("That address doesn't belong to this account");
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

      return paymentModel.createWithOrders(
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
            total: toRupeeDecimal(sumPaise(shopLines)),
            driverPayout: DRIVER_PAYOUT_RUPEES,
            items: shopLines.map((l) => ({
              productId: l.product.productId,
              variantId: l.line.variantId || null,
              name: l.name,
              price: toRupeeDecimal(l.unitPaise),
              quantity: l.line.quantity,
              merchantId: l.merchantId,
            })),
          })),
        },
        tx,
      );
    },
    { timeout: 15_000 },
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
  const payment = await paymentModel.findRefForCustomer(customerId, paymentId);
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
 * so a large batch never holds every row's lock at once.
 */
export const releaseExpiredCheckouts = async (now = new Date()): Promise<number> => {
  const due = await paymentModel.findExpiredIds(now, SWEEP_BATCH);

  let released = 0;
  for (const id of due) {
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
