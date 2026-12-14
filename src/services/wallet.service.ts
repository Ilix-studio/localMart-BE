import Order, { type IOrder } from "../models/Order";
import WalletEntry, { type IWalletEntry } from "../models/WalletEntry";
import { Doc, toRow } from "../models/db";
import { ORDER_STATUS } from "../types/order.types";
import {
  WALLET_ENTRY_STATUS,
  WALLET_OWNER,
  merchantCommissionPercent,
  walletHoldHours,
  type WalletOwner,
} from "../types/wallet.types";
import ErrorResponse from "../utils/errorResponse";
import logger from "../utils/logger";
import { toPaise, toRupees } from "../utils/money";

/*
 * Wallets: a delivered order's money goes to the shop's and the driver's wallet, held for WALLET_HOLD_HOURS
 * (48), then becomes available and is paid to their bank by an admin (recorded with `recordPayout`). Nothing
 * is sent to a bank at delivery. Crediting is idempotent (unique `key`), so the delivery path and the sweeper
 * can both call it.
 */

type EntryDoc = Doc<IWalletEntry>;

const isDuplicate = (err: unknown): boolean => (err as { code?: number })?.code === 11000;

const credit = async (entry: {
  ownerType: WalletOwner;
  ownerId: string;
  order: Pick<Doc<IOrder>, "_id" | "number">;
  grossPaise: number;
  commissionPaise: number;
  deliveredAt: Date;
}): Promise<boolean> => {
  const amountPaise = entry.grossPaise - entry.commissionPaise;
  if (amountPaise <= 0) return false;
  try {
    await WalletEntry.create({
      ownerType: entry.ownerType,
      ownerId: entry.ownerId,
      orderId: entry.order._id,
      orderNumber: entry.order.number,
      grossPaise: entry.grossPaise,
      commissionPaise: entry.commissionPaise,
      amountPaise,
      status: WALLET_ENTRY_STATUS.HELD,
      releaseAt: new Date(entry.deliveredAt.getTime() + walletHoldHours() * 3_600_000),
      key: `earning:${entry.ownerType}:${entry.order._id}`,
    });
    logger.info(`Wallet credited (${entry.ownerType} ${entry.ownerId}, order ${entry.order.number})`, {
      event: "wallet.credited",
      orderId: entry.order._id,
      amountPaise,
    });
    return true;
  } catch (err) {
    if (isDuplicate(err)) return false;
    throw err;
  }
};

/** Credits the shop and the driver of a delivered order. Safe to call again for the same order. */
export const creditDeliveredOrder = async (orderId: string): Promise<void> => {
  const order = await Order.findOne({ _id: orderId }).lean<Doc<IOrder>>();
  if (!order || order.status !== ORDER_STATUS.DELIVERED) return;
  const deliveredAt = order.deliveredAt ?? new Date();

  if (order.merchantId) {
    const grossPaise = order.items.reduce((sum, item) => sum + toPaise(item.price) * item.quantity, 0);
    const commissionPaise = Math.floor((grossPaise * merchantCommissionPercent()) / 100);
    await credit({ ownerType: WALLET_OWNER.MERCHANT, ownerId: order.merchantId, order, grossPaise, commissionPaise, deliveredAt });
  }
  if (order.driverId) {
    await credit({ ownerType: WALLET_OWNER.DRIVER, ownerId: order.driverId, order, grossPaise: toPaise(order.driverPayout), commissionPaise: 0, deliveredAt });
  }
};

/** Held earnings whose time has come become available. Returns how many. */
export const releaseDueEntries = async (now = new Date()): Promise<number> => {
  const result = await WalletEntry.updateMany(
    { status: WALLET_ENTRY_STATUS.HELD, releaseAt: { $lte: now } },
    { $set: { status: WALLET_ENTRY_STATUS.AVAILABLE, releasedAt: now } },
  );
  if (result.modifiedCount > 0) {
    logger.info(`Wallet: ${result.modifiedCount} earnings released`, { event: "wallet.released", count: result.modifiedCount });
  }
  return result.modifiedCount;
};

/**
 * Delivered orders from the last week with no wallet entry yet (the process stopped between delivering and
 * crediting) get credited. Idempotent.
 */
export const backfillRecentDeliveries = async (now = new Date()): Promise<void> => {
  const since = new Date(now.getTime() - 7 * 24 * 3_600_000);
  const recent = await Order.find({ status: ORDER_STATUS.DELIVERED, deliveredAt: { $gte: since } }, { _id: 1 }).lean<{ _id: string }[]>();
  if (recent.length === 0) return;
  const done = new Set(
    (await WalletEntry.find({ orderId: { $in: recent.map((o) => o._id) } }, { orderId: 1, ownerType: 1 }).lean<{ orderId: string; ownerType: string }[]>()).map(
      (e) => `${e.orderId}:${e.ownerType}`,
    ),
  );
  for (const { _id } of recent) {
    if (done.has(`${_id}:${WALLET_OWNER.MERCHANT}`) && done.has(`${_id}:${WALLET_OWNER.DRIVER}`)) continue;
    await creditDeliveredOrder(_id);
  }
};

/** An earning taken back while it is still held (e.g. the delivered order was refunded). Never touches paid money. */
export const reverseHeldEarnings = async (orderId: string): Promise<number> => {
  const result = await WalletEntry.updateMany(
    { orderId, status: { $in: [WALLET_ENTRY_STATUS.HELD, WALLET_ENTRY_STATUS.AVAILABLE] } },
    { $set: { status: WALLET_ENTRY_STATUS.REVERSED } },
  );
  if (result.modifiedCount > 0) logger.warn(`Wallet earnings reversed for order ${orderId}`, { event: "wallet.reversed", orderId });
  return result.modifiedCount;
};

export interface WalletEntryDto {
  id: string;
  orderId: string;
  orderNumber: number;
  /** Rupees. */
  amount: number;
  gross: number;
  commission: number;
  status: string;
  releaseAt: Date;
  releasedAt?: Date;
  paidAt?: Date;
  payoutRef?: string;
  createdAt: Date;
}

export interface WalletDto {
  /** Rupees, delivered but not yet released. */
  held: number;
  /** Rupees, released and waiting for the bank transfer. */
  available: number;
  /** Rupees, already paid to the bank. */
  paid: number;
  holdHours: number;
  /** When the next held earning is released. */
  nextReleaseAt?: Date;
  entries: WalletEntryDto[];
}

const toEntryDto = (e: ReturnType<typeof toRow<EntryDoc>>): WalletEntryDto => ({
  id: e.id,
  orderId: e.orderId,
  orderNumber: e.orderNumber,
  amount: toRupees(e.amountPaise),
  gross: toRupees(e.grossPaise),
  commission: toRupees(e.commissionPaise),
  status: e.status,
  releaseAt: e.releaseAt,
  releasedAt: e.releasedAt ?? undefined,
  paidAt: e.paidAt ?? undefined,
  payoutRef: e.payoutRef ?? undefined,
  createdAt: e.createdAt,
});

export const getWallet = async (ownerType: WalletOwner, ownerId: string, limit = 50): Promise<WalletDto> => {
  // Anything due is released on read too, so the balance is right even between sweeps.
  await releaseDueEntries();
  const totals = await WalletEntry.aggregate<{ _id: string; paise: number; next: Date }>([
    { $match: { ownerType, ownerId, status: { $in: [WALLET_ENTRY_STATUS.HELD, WALLET_ENTRY_STATUS.AVAILABLE, WALLET_ENTRY_STATUS.PAID] } } },
    { $group: { _id: "$status", paise: { $sum: "$amountPaise" }, next: { $min: "$releaseAt" } } },
  ]);
  const by = (status: string) => totals.find((t) => t._id === status);
  const entries = await WalletEntry.find({ ownerType, ownerId })
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 200))
    .lean<EntryDoc[]>();
  return {
    held: toRupees(by(WALLET_ENTRY_STATUS.HELD)?.paise ?? 0),
    available: toRupees(by(WALLET_ENTRY_STATUS.AVAILABLE)?.paise ?? 0),
    paid: toRupees(by(WALLET_ENTRY_STATUS.PAID)?.paise ?? 0),
    holdHours: walletHoldHours(),
    nextReleaseAt: by(WALLET_ENTRY_STATUS.HELD)?.next,
    entries: entries.map((e) => toEntryDto(toRow(e))),
  };
};

export interface OwedDto {
  ownerType: string;
  ownerId: string;
  /** Rupees available now. */
  available: number;
  entries: number;
}

/** Everyone with released money still to be paid to their bank. */
export const listOwed = async (ownerType?: string): Promise<OwedDto[]> => {
  await releaseDueEntries();
  const rows = await WalletEntry.aggregate<{ _id: { ownerType: string; ownerId: string }; paise: number; count: number }>([
    { $match: { status: WALLET_ENTRY_STATUS.AVAILABLE, ...(ownerType ? { ownerType } : {}) } },
    { $group: { _id: { ownerType: "$ownerType", ownerId: "$ownerId" }, paise: { $sum: "$amountPaise" }, count: { $sum: 1 } } },
    { $sort: { paise: -1 } },
  ]);
  return rows.map((r) => ({ ownerType: r._id.ownerType, ownerId: r._id.ownerId, available: toRupees(r.paise), entries: r.count }));
};

/**
 * An admin records that they paid an owner's available balance to their bank. Marks exactly the entries it
 * found as paid (an entry released a moment later waits for the next payout); the same reference can't be
 * used twice.
 */
export const recordPayout = async (input: {
  ownerType: WalletOwner;
  ownerId: string;
  reference: string;
  paidBy: string;
}): Promise<{ paidPaise: number; entries: number }> => {
  if (await WalletEntry.exists({ payoutRef: input.reference })) {
    throw ErrorResponse.validation("This payout reference was already used");
  }
  await releaseDueEntries();
  const ids = (
    await WalletEntry.find({ ownerType: input.ownerType, ownerId: input.ownerId, status: WALLET_ENTRY_STATUS.AVAILABLE }, { _id: 1 }).lean<{ _id: string }[]>()
  ).map((e) => e._id);
  if (ids.length === 0) throw ErrorResponse.validation("Nothing is available to pay");

  await WalletEntry.updateMany(
    { _id: { $in: ids }, status: WALLET_ENTRY_STATUS.AVAILABLE },
    { $set: { status: WALLET_ENTRY_STATUS.PAID, paidAt: new Date(), payoutRef: input.reference, paidBy: input.paidBy } },
  );
  const [sum] = await WalletEntry.aggregate<{ paise: number; count: number }>([
    { $match: { payoutRef: input.reference } },
    { $group: { _id: null, paise: { $sum: "$amountPaise" }, count: { $sum: 1 } } },
  ]);
  logger.info(`Wallet payout recorded (${input.ownerType} ${input.ownerId})`, {
    event: "wallet.paid",
    ownerId: input.ownerId,
    amountPaise: sum?.paise ?? 0,
  });
  return { paidPaise: sum?.paise ?? 0, entries: sum?.count ?? 0 };
};

/** Releases due earnings and credits any delivery that was missed, on a timer. */
export const startWalletSweeper = (everyMs = 60_000): NodeJS.Timeout => {
  const timer = setInterval(() => {
    releaseDueEntries()
      .then(() => backfillRecentDeliveries())
      .catch((err) => logger.error("Wallet sweep failed", { event: "wallet.sweep_failed", error: err }));
  }, everyMs);
  timer.unref();
  return timer;
};
