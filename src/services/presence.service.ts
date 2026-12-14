import Driver from "../models/Driver";
import Order from "../models/Order";
import { DRIVER_AVAILABILITY } from "../types/driver.types";
import { heartbeatTtlSeconds } from "../types/driver.types";
import type { LatLng } from "../types/geo.types";
import { DRIVER_ACTIVE_STATUSES, ORDER_STATUS } from "../types/order.types";
import { toGeoPoint } from "../utils/geo";
import logger from "../utils/logger";

/*
 * Driver presence. The backend is the authority on who is online: a phone that is killed, loses signal or
 * runs out of battery cannot say goodbye, so a driver with no heartbeat for DRIVER_HEARTBEAT_TTL_SECONDS is
 * set offline here. A driver who is carrying a delivery is never touched: their order carries on.
 */

const cutoff = (now: Date): Date => new Date(now.getTime() - heartbeatTtlSeconds() * 1000);

/** Records that the driver's app is alive (and where), without changing whether they are online. */
export const recordHeartbeat = async (
  driverId: string,
  position?: LatLng | null,
  now = new Date(),
): Promise<{ online: boolean; availability: string }> => {
  const driver = await Driver.findOneAndUpdate(
    { _id: driverId },
    { $set: { lastHeartbeatAt: now, ...(position ? { location: toGeoPoint(position), locationAt: now } : {}) } },
    { returnDocument: "after", projection: { isAvailable: 1, availabilityStatus: 1 }, timestamps: false },
  )
    .orFail()
    .lean<{ isAvailable: boolean; availabilityStatus: string }>();
  // A driver who was online before presence existed has no status yet: bring them in line.
  if (driver.isAvailable && driver.availabilityStatus === DRIVER_AVAILABILITY.OFFLINE) {
    await Driver.updateOne(
      { _id: driverId, isAvailable: true, availabilityStatus: DRIVER_AVAILABILITY.OFFLINE },
      { $set: { availabilityStatus: DRIVER_AVAILABILITY.ONLINE } },
      { timestamps: false },
    );
    return { online: true, availability: DRIVER_AVAILABILITY.ONLINE };
  }
  return { online: driver.isAvailable, availability: driver.availabilityStatus };
};

/** Goes online: free for offers, or busy if a delivery is already in hand. */
export const goOnline = async (driverId: string, now = new Date()): Promise<void> => {
  const active = await Order.findOne(
    { driverId, status: { $in: DRIVER_ACTIVE_STATUSES } },
    { _id: 1 },
  ).lean<{ _id: string }>();
  await Driver.updateOne(
    { _id: driverId },
    {
      $set: {
        isAvailable: true,
        lastHeartbeatAt: now,
        availabilityStatus: active ? DRIVER_AVAILABILITY.BUSY : DRIVER_AVAILABILITY.ONLINE,
        currentOrderId: active?._id ?? null,
      },
    },
    { timestamps: false },
  );
};

/** Goes offline. The caller has already refused this while a delivery is in hand. */
export const goOffline = async (driverId: string): Promise<void> => {
  await Driver.updateOne(
    { _id: driverId },
    { $set: { isAvailable: false, availabilityStatus: DRIVER_AVAILABILITY.OFFLINE, currentOrderId: null } },
    { timestamps: false },
  );
};

/**
 * Takes one driver for one offer, atomically: only a driver who is online, free and recently heard from can
 * be claimed, and only one offer can claim them. False if someone else got there first or they went quiet.
 */
export const claimForOffer = async (driverId: string, orderId: string, now = new Date()): Promise<boolean> => {
  try {
    const claimed = await Driver.updateOne(
      {
        _id: driverId,
        isAvailable: true,
        availabilityStatus: DRIVER_AVAILABILITY.ONLINE,
        lastHeartbeatAt: { $gte: cutoff(now) },
      },
      { $set: { availabilityStatus: DRIVER_AVAILABILITY.OFFERED, currentOrderId: orderId } },
      { timestamps: false },
    );
    return claimed.matchedCount === 1;
  } catch (err) {
    // The unique index on currentOrderId: this order already has a driver holding it.
    logger.warn(`Could not claim driver ${driverId} for order ${orderId}`, { error: err });
    return false;
  }
};

/** An offer ended without the driver taking it (rejected or lapsed): they are free again. */
export const releaseFromOffer = async (driverId: string, orderId: string): Promise<void> => {
  await Driver.updateOne(
    { _id: driverId, availabilityStatus: DRIVER_AVAILABILITY.OFFERED, currentOrderId: orderId },
    { $set: { availabilityStatus: DRIVER_AVAILABILITY.ONLINE, currentOrderId: null } },
    { timestamps: false },
  );
};

/** The driver took a delivery (accepted an offer, or one open to all). */
export const markBusy = async (driverId: string, orderId: string): Promise<void> => {
  await Driver.updateOne(
    { _id: driverId, isAvailable: true },
    { $set: { availabilityStatus: DRIVER_AVAILABILITY.BUSY, currentOrderId: orderId } },
    { timestamps: false },
  );
};

/** The driver finished or gave up their delivery: free again, if they are still online. */
export const markFree = async (driverId: string, orderId: string): Promise<void> => {
  await Driver.updateOne(
    { _id: driverId, currentOrderId: orderId, isAvailable: true },
    { $set: { availabilityStatus: DRIVER_AVAILABILITY.ONLINE, currentOrderId: null } },
    { timestamps: false },
  );
  await Driver.updateOne(
    { _id: driverId, currentOrderId: orderId, isAvailable: false },
    { $set: { currentOrderId: null } },
    { timestamps: false },
  );
};

/**
 * Sets every online driver with no recent heartbeat offline, and lets an offer they were holding lapse so it
 * goes to the next driver. A driver carrying a delivery is skipped. Returns how many were set offline.
 * Idempotent: running it twice changes nothing the second time.
 */
export const expireStaleDrivers = async (now = new Date()): Promise<number> => {
  const busy = await Order.distinct("driverId", {
    driverId: { $ne: null },
    status: { $in: DRIVER_ACTIVE_STATUSES },
  });
  const stale = await Driver.find(
    {
      isAvailable: true,
      _id: { $nin: busy },
      availabilityStatus: { $ne: DRIVER_AVAILABILITY.BUSY },
      $or: [{ lastHeartbeatAt: null }, { lastHeartbeatAt: { $lt: cutoff(now) } }],
    },
    { _id: 1 },
  ).lean<{ _id: string }[]>();
  if (stale.length === 0) return 0;

  const ids = stale.map((d) => d._id);
  // Guarded on the same staleness, so a heartbeat that lands meanwhile keeps the driver online.
  const result = await Driver.updateMany(
    { _id: { $in: ids }, isAvailable: true, $or: [{ lastHeartbeatAt: null }, { lastHeartbeatAt: { $lt: cutoff(now) } }] },
    { $set: { isAvailable: false, availabilityStatus: DRIVER_AVAILABILITY.OFFLINE, currentOrderId: null } },
    { timestamps: false },
  );
  // Let any offer they held run out now; the dispatch sweeper then offers it on.
  await Order.updateMany(
    { status: ORDER_STATUS.READY, driverId: null, offeredDriverId: { $in: ids } },
    { $set: { offerExpiresAt: now } },
  );
  logger.warn(`Driver heartbeat expired: ${result.modifiedCount} driver(s) set offline`, { event: "driver.heartbeat_expired", count: result.modifiedCount });
  return result.modifiedCount;
};

/** Runs `expireStaleDrivers` on a timer. The timer doesn't keep the process alive. */
export const startPresenceSweeper = (everyMs = 15_000): NodeJS.Timeout => {
  const timer = setInterval(() => {
    expireStaleDrivers().catch((err) => logger.error("Expiring stale drivers failed", { error: err }));
  }, everyMs);
  timer.unref();
  return timer;
};
