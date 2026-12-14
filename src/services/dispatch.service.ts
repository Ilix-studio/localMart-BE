import Driver from "../models/Driver";
import Merchant from "../models/Merchant";
import Order from "../models/Order";
import { Doc } from "../models/db";
import type { IOrder } from "../models/Order";
import { devSkipsApproval, PROFILE_STATUS } from "../types/auth.types";
import { DRIVER_AVAILABILITY, heartbeatTtlSeconds } from "../types/driver.types";
import type { LatLng } from "../types/geo.types";
import { DRIVER_ACTIVE_STATUSES, ORDER_STATUS } from "../types/order.types";
import { fromGeoPoint, haversineMeters } from "../utils/geo";
import logger from "../utils/logger";
import { tellOrder } from "./customerNotice.service";
import { notifyAdmins, notifyDriver, notifyMerchant } from "./notification.service";
import { claimForOffer, markFree, releaseFromOffer } from "./presence.service";

/*
 * Dispatch, as on Blinkit: a ready order is offered to ONE driver at a time, the
 * nearest online driver who is free. They get OFFER_SECONDS to accept. If they
 * reject, or the time runs out, the next nearest is offered it, and so on. When
 * no one is left to offer it to, it opens to every online driver who hasn't
 * turned it down, so an order is never stuck.
 *
 * Every move is a guarded update on the order's state, so a driver accepting
 * while the sweeper expires their offer can't both win.
 */

/** How long a driver has to accept an offer. */
export const OFFER_SECONDS = 30;
/** A driver's position older than this is no use for ranking. */
const LOCATION_FRESH_MS = 10 * 60 * 1000;
/** Pause between sweeps for lapsed offers. */
const SWEEP_EVERY_MS = 5_000;

interface DriverRow {
  _id: string;
  location: { type: "Point"; coordinates: [number, number] } | null;
  locationAt: Date | null;
}

/** The drivers who could take this order, nearest to the shop first; those without a recent position come last. */
const rankedDrivers = async (shop: LatLng | null, excluded: string[], now: Date): Promise<string[]> => {
  const busy = await Order.distinct("driverId", {
    driverId: { $ne: null },
    status: { $in: DRIVER_ACTIVE_STATUSES },
  });
  const drivers = await Driver.find(
    {
      isAvailable: true,
      isActive: true,
      // Only a driver who is free and was heard from lately: never a ghost whose app is gone.
      availabilityStatus: DRIVER_AVAILABILITY.ONLINE,
      lastHeartbeatAt: { $gte: new Date(now.getTime() - heartbeatTtlSeconds() * 1000) },
      ...(devSkipsApproval() ? {} : { profileStatus: PROFILE_STATUS.APPROVED }),
      _id: { $nin: [...excluded, ...busy] },
    },
    { location: 1, locationAt: 1 },
  ).lean<DriverRow[]>();

  const distance = (d: DriverRow): number => {
    const fresh = d.location && d.locationAt && now.getTime() - d.locationAt.getTime() < LOCATION_FRESH_MS;
    return shop && fresh && d.location ? haversineMeters(shop, fromGeoPoint(d.location)) : Infinity;
  };
  return drivers
    .map((d) => ({ id: d._id, away: distance(d) }))
    .sort((a, b) => a.away - b.away)
    .map((d) => d.id);
};

type Dispatchable = Pick<Doc<IOrder>, "_id" | "number" | "merchantId" | "customerId" | "rejectedDriverIds" | "driverPayout">;

/**
 * Offers a ready, unclaimed order to the next nearest driver, or opens it to the
 * pool when none is left. Returns the driver offered, or null. Never throws.
 */
export const offerOrder = async (orderId: string, now = new Date()): Promise<string | null> => {
  try {
    const order = await Order.findOne(
      { _id: orderId, status: ORDER_STATUS.READY, driverId: null },
      { number: 1, merchantId: 1, customerId: 1, rejectedDriverIds: 1, driverPayout: 1 },
    ).lean<Dispatchable>();
    if (!order) return null;

    const shopDoc = order.merchantId
      ? await Merchant.findOne({ _id: order.merchantId }, { location: 1 }).lean<{
          location: DriverRow["location"];
        }>()
      : null;
    const shop = shopDoc?.location ? fromGeoPoint(shopDoc.location) : null;

    // Take the nearest driver who can still be claimed: each claim is atomic, so two orders offered at
    // the same moment can never hold the same driver.
    let next: string | null = null;
    for (const candidate of await rankedDrivers(shop, order.rejectedDriverIds, now)) {
      if (await claimForOffer(candidate, orderId, now)) {
        next = candidate;
        break;
      }
    }

    const offered = await Order.updateOne(
      { _id: orderId, status: ORDER_STATUS.READY, driverId: null },
      next
        ? {
            $set: {
              offeredDriverId: next,
              offerExpiresAt: new Date(now.getTime() + OFFER_SECONDS * 1000),
              waitingForDriverSince: null,
              lastDispatchAt: now,
            },
          }
        : { $set: { offeredDriverId: null, offerExpiresAt: null, lastDispatchAt: now } },
    );
    if (offered.matchedCount === 0) {
      // The order moved on (taken, cancelled) while we were choosing: give the driver back.
      if (next) await releaseFromOffer(next, orderId);
      return null;
    }
    if (!next) {
      await markWaitingForDriver(orderId, order, now);
      return null;
    }

    void notifyDriver(
      next,
      {
        title: "New delivery",
        body: `#${order.number} · ₹${Number(order.driverPayout)} · accept within ${OFFER_SECONDS}s`,
        data: { type: "delivery.offer", orderId },
      },
      `Delivery ${order.number} offer`,
    );
    logger.info(`Delivery ${order.number} offered to driver ${next}`);
    return next;
  } catch (err) {
    logger.error(`Offering order ${orderId} failed`, { error: err });
    return null;
  }
};

/**
 * A driver turns a delivery down: an offer made to them, a delivery open to all, or one they
 * accepted but haven't collected. It is never offered to them again, and goes to the next driver.
 * Returns false if the delivery isn't theirs to turn down.
 */
export const declineDelivery = async (orderId: string, driverId: string): Promise<boolean> => {
  const turnedDown = { $addToSet: { rejectedDriverIds: driverId } };
  const ready = { _id: orderId, status: ORDER_STATUS.READY };

  // An offer made to this driver, or a delivery they accepted: take it back and offer it on.
  for (const mine of [{ driverId: null, offeredDriverId: driverId }, { driverId }]) {
    const moved = await Order.updateOne(
      { ...ready, ...mine },
      { ...turnedDown, $set: { driverId: null, offeredDriverId: null, offerExpiresAt: null } },
    );
    if (moved.matchedCount > 0) {
      // They were holding the offer, or carrying the accepted delivery: free them, then offer it on.
      await releaseFromOffer(driverId, orderId);
      await markFree(driverId, orderId);
      await offerOrder(orderId);
      return true;
    }
  }

  // Open to everyone: it just stops showing for this driver.
  const hidden = await Order.updateOne({ ...ready, driverId: null, offeredDriverId: null }, turnedDown);
  return hidden.matchedCount > 0;
};

/** Passes every lapsed offer to the next driver. Returns how many it moved on. */
export const expireOffers = async (now = new Date()): Promise<number> => {
  const lapsed = await Order.find(
    {
      status: ORDER_STATUS.READY,
      driverId: null,
      offeredDriverId: { $ne: null },
      offerExpiresAt: { $lte: now },
    },
    { offeredDriverId: 1 },
  ).lean<{ _id: string; offeredDriverId: string }[]>();

  let moved = 0;
  for (const order of lapsed) {
    // Guarded on the same offer, so a driver who accepted a moment ago keeps the delivery.
    const result = await Order.updateOne(
      {
        _id: order._id,
        status: ORDER_STATUS.READY,
        driverId: null,
        offeredDriverId: order.offeredDriverId,
        offerExpiresAt: { $lte: now },
      },
      {
        $addToSet: { rejectedDriverIds: order.offeredDriverId },
        $set: { offeredDriverId: null, offerExpiresAt: null },
      },
    );
    if (result.matchedCount > 0) {
      moved += 1;
      await releaseFromOffer(order.offeredDriverId, order._id);
      await offerOrder(order._id, now);
    }
  }
  return moved;
};

/** Runs `expireOffers` on a timer. The timer doesn't keep the process alive. */
export const startDispatchSweeper = (everyMs = SWEEP_EVERY_MS): NodeJS.Timeout => {
  const timer = setInterval(() => {
    expireOffers()
      .then(() => dispatchWaitingOrders())
      .catch((err) => logger.error("Sweeping lapsed delivery offers failed", { error: err }));
  }, everyMs);
  timer.unref();
  return timer;
};

/**
 * A ready order nobody could be offered: it is WAITING_FOR_DRIVER (`waitingForDriverSince`). The shop, the
 * customer and the admins are told once (never on every retry), and the order stays open to every online
 * driver who hasn't turned it down.
 */
const markWaitingForDriver = async (orderId: string, order: Dispatchable, now: Date): Promise<void> => {
  await Order.updateOne({ _id: orderId, waitingForDriverSince: null }, { $set: { waitingForDriverSince: now } });
  const first = await Order.updateOne(
    { _id: orderId, status: ORDER_STATUS.READY, driverId: null, driverWaitNotifiedAt: null },
    { $set: { driverWaitNotifiedAt: now } },
  );
  if (first.matchedCount === 0) return;

  logger.warn("No driver available for a ready order", { event: "dispatch.no_driver", orderId, merchantId: order.merchantId });
  const data = { type: "order.waiting_for_driver", orderId };
  if (order.merchantId) {
    void notifyMerchant(order.merchantId, { title: `Order #${order.number}`, body: "No delivery partner is free yet. Pickup may be delayed.", data }, `Order ${order.number}`);
  }
  await tellOrder(order.customerId, orderId, order.number, "order.waiting_for_driver");
  void notifyAdmins({ title: "No driver available", body: `Order #${order.number} is ready and waiting for a delivery partner.`, data }, `Order ${order.number}`);
};

/** How long dispatch waits before trying a waiting order again. */
const retrySeconds = (): number => {
  const value = Number(process.env.DISPATCH_RETRY_SECONDS);
  return Number.isFinite(value) && value > 0 ? value : 20;
};

/**
 * Tries again for ready orders nobody holds: a driver may have come online or finished a delivery. `force`
 * ignores the retry spacing (used the moment a driver becomes available). Returns how many were offered.
 * Never offers an order to two drivers: each offer is a guarded update.
 */
export const dispatchWaitingOrders = async (now = new Date(), force = false): Promise<number> => {
  const due = await Order.find(
    {
      status: ORDER_STATUS.READY,
      driverId: null,
      offeredDriverId: null,
      ...(force ? {} : { $or: [{ lastDispatchAt: null }, { lastDispatchAt: { $lte: new Date(now.getTime() - retrySeconds() * 1000) } }] }),
    },
    { _id: 1 },
  )
    .sort({ readyAt: 1 })
    .limit(50)
    .lean<{ _id: string }[]>();
  let offered = 0;
  for (const o of due) if (await offerOrder(o._id, now)) offered += 1;
  return offered;
};
