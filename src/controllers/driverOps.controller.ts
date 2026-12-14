import { merchantDisplayName } from "../utils/merchantName";
import { Response } from "express";
import asyncHandler from "express-async-handler";

import type { QueryFilter } from "mongoose";

import logger from "../utils/logger";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import { Doc, transaction } from "../models/db";
import Driver from "../models/Driver";
import Order, { type IOrder } from "../models/Order";
import {
  findOrdersWithDetails,
  findOrderWithDetails,
  OrderWithItems,
} from "../services/order.service";
import {
  navigationUrl,
  planTrip,
  rankByTrip,
  toTripDto,
  type Trip,
  type TripDto,
} from "../services/route.service";
import { tellOrder } from "../services/customerNotice.service";
import { canTransition } from "../services/orderTransitions";
import { declineDelivery, dispatchWaitingOrders } from "../services/dispatch.service";
import { goOffline, goOnline, markBusy, markFree, recordHeartbeat } from "../services/presence.service";
import { creditDeliveredOrder } from "../services/wallet.service";
import { AuthedRequest } from "../types/auth.types";
import type { LatLng } from "../types/geo.types";
import { DRIVER_ACTIVE_STATUSES, ORDER_STATUS } from "../types/order.types";
import { fromGeoPoint, parseLatLng, toGeoPoint } from "../utils/geo";

/**
 * Where a delivery is, as the driver sees it. It folds the order status and
 * the assignment into one value:
 *   offered    ready, offered to this driver, who has until `offerExpiresAt` to accept or reject
 *   available  ready, nobody has it (open to every online driver who hasn't rejected it)
 *   accepted   ready, this driver has it but hasn't collected
 *   picked_up  out for delivery
 *   delivered  done
 */
export type DeliveryStage = "offered" | "available" | "accepted" | "picked_up" | "delivered";

export interface DeliveryDto {
  id: string;
  number: number;
  stage: DeliveryStage;
  shopName: string;
  shopArea: string;
  customerName: string;
  address: string;
  /** "qty × name" lines to hand over. */
  items: string[];
  /** Rupees. */
  payout: number;
  readyAt?: Date;
  deliveredAt?: Date;
  /** For an `offered` delivery: when the offer lapses and goes to the next driver. */
  offerExpiresAt?: Date;
  /** Where the shop is, from its photo, and the photo itself, so the driver can find it and recognise it. */
  pickup?: LatLng;
  shopPhotoUrl?: string;
  /** The customer's pinned door. Only for the driver carrying the delivery. */
  dropoff?: LatLng;
  /** What is left of the trip, estimated; absent while the shop or the door has no position. */
  trip?: TripDto;
  /** Google Maps turn-by-turn links to the shop and, for the driver carrying it, to the door. */
  navigation?: { toShop?: string; toCustomer?: string };
}

const stageOf = (order: OrderWithItems, driverId?: string): DeliveryStage => {
  if (order.status === ORDER_STATUS.DELIVERED) return "delivered";
  if (order.status === ORDER_STATUS.OUT_FOR_DELIVERY) return "picked_up";
  if (order.driverId) return "accepted";
  return driverId && order.offeredDriverId === driverId ? "offered" : "available";
};

/** What every delivery shows, with or without positions. */
const deliveryFields = (order: OrderWithItems, stage: DeliveryStage) => ({
  id: order.id,
  number: order.number,
  stage,
  shopName: order.merchant ? merchantDisplayName(order.merchant) : "Shop",
  shopArea: order.merchant?.area ?? "",
  customerName: order.customer?.name ?? order.customer?.phoneNumber ?? "Customer",
  address: [order.addressLine1, order.addressCity].filter(Boolean).join(", "),
  items: order.items.map((i) => `${i.quantity} × ${i.name}`),
  payout: Number(order.driverPayout),
  readyAt: order.readyAt ?? undefined,
  deliveredAt: order.deliveredAt ?? undefined,
});

const shopAt = (order: OrderWithItems): LatLng | null =>
  order.merchant?.location ? fromGeoPoint(order.merchant.location) : null;

const doorAt = (order: OrderWithItems): LatLng | null =>
  order.addressLocation ? fromGeoPoint(order.addressLocation) : null;

/** The trip left for this order, from the driver's position when the app sent it. */
const tripOf = (order: OrderWithItems, driverAt: LatLng | null, now = new Date()): Trip | null =>
  planTrip({ status: order.status, shop: shopAt(order), home: doorAt(order), driver: driverAt, now });

const toDeliveryDto = (
  order: OrderWithItems,
  driverId: string,
  trip = tripOf(order, null),
): DeliveryDto => {
  const stage = stageOf(order, driverId);
  const shop = shopAt(order);
  // A door is the customer's home: only the driver taking the order there gets its exact position.
  const door = stage === "accepted" || stage === "picked_up" ? doorAt(order) : null;
  return {
    ...deliveryFields(order, stage),
    ...(stage === "offered" && order.offerExpiresAt ? { offerExpiresAt: order.offerExpiresAt } : {}),
    pickup: shop ?? undefined,
    shopPhotoUrl: order.merchant?.shopPhotoUrl ?? undefined,
    dropoff: door ?? undefined,
    trip: trip ? toTripDto(trip) : undefined,
    navigation:
      shop || door
        ? {
            ...(shop && stage !== "picked_up" && stage !== "delivered" ? { toShop: navigationUrl(shop) } : {}),
            ...(door ? { toCustomer: navigationUrl(door) } : {}),
          }
        : undefined,
  };
};

/**
 * @desc    Deliveries this driver can take, is carrying, or has finished
 * @route   GET /api/drivers/me/deliveries?lat=&lng= (the driver's position, optional)
 * @access  Approved Driver
 *
 * With the driver's position, each trip starts from where they are, and the
 * deliveries waiting for a driver come quickest-to-finish first (rankByTrip).
 * Without it, trips start at the shop and the list stays newest first.
 */
export const listDeliveries = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const driverId = String(req.auth?.id);

    const driverAt = parseLatLng(req.query.lat, req.query.lng);
    const now = new Date();

    const [driver, orders] = await Promise.all([
      // The position that came with this poll is where dispatch finds the nearest driver.
      Driver.findOneAndUpdate(
        { _id: driverId },
        driverAt ? { $set: { lastHeartbeatAt: now, location: toGeoPoint(driverAt), locationAt: now } } : { $set: { lastHeartbeatAt: now } },
        { returnDocument: "after", projection: { isAvailable: 1 }, timestamps: false },
      )
        .orFail()
        .lean<{ isAvailable: boolean }>(),
      findOrdersWithDetails(
        {
          $or: [
            // Waiting for a driver: offered to this one (and not yet lapsed), or open to all, unless they turned it down.
            {
              status: ORDER_STATUS.READY,
              driverId: null,
              rejectedDriverIds: { $ne: driverId },
              $or: [
                { offeredDriverId: driverId, offerExpiresAt: { $gt: now } },
                { offeredDriverId: null },
              ],
            },
            { driverId, status: { $in: [...DRIVER_ACTIVE_STATUSES, ORDER_STATUS.DELIVERED] } },
          ],
        },
        { limit: 100 },
      ),
    ]);

    const planned = orders.map((order) => ({ order, trip: tripOf(order, driverAt, now) }));
    const isWaiting = ({ order }: (typeof planned)[number]) => stageOf(order, driverId) === "available";
    // An offer made to this driver always comes first; then the open deliveries, quickest first.
    const offered = planned.filter(({ order }) => stageOf(order, driverId) === "offered");
    const waiting = planned.filter(isWaiting);
    const others = planned.filter((p) => !isWaiting(p) && !offered.includes(p));
    const ordered = [...offered, ...(driverAt ? rankByTrip(waiting, ({ trip }) => trip) : waiting), ...others];

    res.status(200).json({
      success: true,
      data: {
        online: driver.isAvailable,
        deliveries: ordered.map(({ order, trip }) => toDeliveryDto(order, driverId, trip)),
      },
    });
  },
);

/**
 * @desc    Go online or offline
 * @route   PATCH /api/drivers/me/online
 * @access  Approved Driver
 */
export const setOnline = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    if (typeof req.body?.online !== "boolean") {
      throw ErrorResponse.validation("online must be true or false");
    }
    const driverId = String(req.auth?.id);

    // A driver can't go off the grid with someone's order in the car.
    if (!req.body.online) {
      const active = await Order.countDocuments({
        driverId,
        status: { $in: DRIVER_ACTIVE_STATUSES },
      });
      if (active > 0) {
        throw new ErrorResponse(
          "Finish your current delivery first",
          409,
          ERROR_CODES.VALIDATION_FAILED,
        );
      }
    }

    if (req.body.online) {
      await goOnline(driverId);
      // Orders waiting for a driver can be offered to the one who just became available.
      void dispatchWaitingOrders(new Date(), true);
    } else await goOffline(driverId);
    const driver = await Driver.findOne({ _id: driverId }, { isAvailable: 1 })
      .orFail()
      .lean<{ isAvailable: boolean }>();
    res.status(200).json({ success: true, data: { online: driver.isAvailable } });
  },
);

/**
 * @desc    Take the next step on a delivery: accept, pick up, then deliver
 * @route   POST /api/drivers/me/deliveries/:id/advance
 * @access  Approved Driver
 *
 * The step is derived from where the delivery is, never from the request, so
 * a driver can only ever move forward by one.
 */
export const advanceDelivery = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const driverId = String(req.auth?.id);
    const id = String(req.params.id);

    const result = await transaction(
      async (tx): Promise<{ error: [number, string] } | { order: OrderWithItems }> => {
        // Serialise this driver's own taps, so two quick "accept"s can't both
        // pass the one-delivery-at-a-time check below: both transactions
        // write the driver first, MongoDB lets only one of them through, and
        // the other is re-run and then sees the delivery it took.
        await Driver.updateOne(
          { _id: driverId },
          { $currentDate: { updatedAt: true } },
          { session: tx, timestamps: false },
        );

        const order = await Order.findOne(
          { _id: id },
          { status: 1, driverId: 1, offeredDriverId: 1, offerExpiresAt: 1, rejectedDriverIds: 1 },
          { session: tx },
        ).lean<
          Pick<
            Doc<IOrder>,
            "_id" | "status" | "driverId" | "offeredDriverId" | "offerExpiresAt" | "rejectedDriverIds"
          >
        >();
        if (!order) return { error: [404, "Delivery not found"] };

        const mine = order.driverId === driverId;
        let where: QueryFilter<Doc<IOrder>>;
        let data: Partial<Pick<IOrder, "driverId" | "status" | "deliveredAt" | "offeredDriverId" | "offerExpiresAt" | "waitingForDriverSince">>;

        if (order.status === ORDER_STATUS.READY && order.driverId === null) {
          // available -> accepted
          const driver = await Driver.findOne(
            { _id: driverId },
            { isAvailable: 1 },
            { session: tx },
          )
            .orFail()
            .lean<{ isAvailable: boolean }>();
          if (!driver.isAvailable) return { error: [409, "Go online to accept deliveries"] };

          const active = await Order.countDocuments(
            { driverId, status: { $in: DRIVER_ACTIVE_STATUSES } },
            { session: tx },
          );
          if (active > 0) return { error: [409, "Finish your current delivery first"] };

          // Offered to someone else, or turned down by this driver: not theirs to take.
          const offeredToMe = order.offeredDriverId === driverId;
          if (order.offeredDriverId && !offeredToMe) {
            return { error: [409, "This delivery was offered to another driver"] };
          }
          if (offeredToMe && (order.offerExpiresAt?.getTime() ?? 0) <= Date.now()) {
            return { error: [409, "This offer has expired"] };
          }
          if (order.rejectedDriverIds.includes(driverId)) {
            return { error: [409, "You turned this delivery down"] };
          }

          // Claimed only if nobody else got there first; the offer is spent.
          where = { _id: id, status: ORDER_STATUS.READY, driverId: null, offeredDriverId: order.offeredDriverId };
          data = { driverId, offeredDriverId: null, offerExpiresAt: null, waitingForDriverSince: null };
        } else if (mine && order.status === ORDER_STATUS.READY) {
          // accepted -> picked_up
          if (!canTransition(order.status, ORDER_STATUS.OUT_FOR_DELIVERY, "driver")) return { error: [409, "This delivery can't be picked up yet"] };
          where = { _id: id, driverId, status: ORDER_STATUS.READY };
          data = { status: ORDER_STATUS.OUT_FOR_DELIVERY };
        } else if (mine && order.status === ORDER_STATUS.OUT_FOR_DELIVERY) {
          // picked_up -> delivered
          if (!canTransition(order.status, ORDER_STATUS.DELIVERED, "driver")) return { error: [409, "This delivery can't be completed yet"] };
          where = { _id: id, driverId, status: ORDER_STATUS.OUT_FOR_DELIVERY };
          data = { status: ORDER_STATUS.DELIVERED, deliveredAt: new Date() };
        } else {
          return { error: [409, "This delivery can't be moved any further"] };
        }

        const moved = await Order.updateOne(where, { $set: data }, { session: tx });
        if (moved.matchedCount === 0) return { error: [409, "Another driver just took this delivery"] };

        const updated = await findOrderWithDetails({ _id: id }, tx);
        if (!updated) return { error: [404, "Delivery not found"] };
        return { order: updated };
      },
    );

    if ("error" in result) {
      throw new ErrorResponse(
        result.error[1],
        result.error[0],
        result.error[0] === 404 ? ERROR_CODES.NOT_FOUND : ERROR_CODES.VALIDATION_FAILED,
      );
    }

    const stageNow = stageOf(result.order, driverId);
    const event = { accepted: "order.driver_assigned", picked_up: "order.out_for_delivery", delivered: "order.delivered" }[stageNow as string];
    if (event) void tellOrder(result.order.customerId, result.order.id, result.order.number, event);

    // The money goes to the wallets (held, not to a bank); the sweeper credits it later if this fails.
    if (stageNow === "delivered") {
      await creditDeliveredOrder(result.order.id).catch((err) =>
        logger.error(`Wallet not credited for order ${result.order.id}`, { event: "wallet.credit_failed", error: err }),
      );
    }

    // Presence bookkeeping must not undo a move that already happened.
    try {
      if (stageNow === "accepted") await markBusy(driverId, result.order.id);
      if (stageNow === "delivered") {
        await markFree(driverId, result.order.id);
        void dispatchWaitingOrders(new Date(), true);
      }
    } catch (err) {
      logger.error(`Driver ${driverId} presence not updated after ${stageNow}`, { error: err });
    }
    logger.info(`Delivery ${result.order.number} -> ${stageNow} (driver ${driverId})`);
    res.status(200).json({ success: true, data: toDeliveryDto(result.order, driverId) });
  },
);

/**
 * @desc    Turn a delivery down: an offer, one open to everyone, or one accepted but not yet collected
 * @route   POST /api/drivers/me/deliveries/:id/reject
 * @access  Approved Driver
 *
 * The delivery goes to the next nearest online driver and is never shown to this one again.
 * Once it is picked up it can't be turned down.
 */
export const rejectDelivery = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const driverId = String(req.auth?.id);
  const id = String(req.params.id);

  if (!(await declineDelivery(id, driverId))) {
    throw new ErrorResponse("This delivery can't be turned down", 409, ERROR_CODES.VALIDATION_FAILED);
  }
  logger.info(`Delivery ${id} turned down by driver ${driverId}`);
  res.status(200).json({ success: true, message: "Delivery rejected" });
});

/**
 * @desc    "I'm still here": the app sends this every 15-20 s while online
 * @route   POST /api/drivers/me/heartbeat   { lat?, lng? }
 * @access  Approved Driver
 *
 * Presence is decided by the backend: a driver whose heartbeats stop is set offline after
 * DRIVER_HEARTBEAT_TTL_SECONDS (presence.service). The reply says what the backend thinks, so an app that
 * was set offline while it had no signal finds out and shows it.
 */
export const heartbeat = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const driverId = String(req.auth?.id);
  const state = await recordHeartbeat(driverId, parseLatLng(req.body?.lat, req.body?.lng));
  res.status(200).json({ success: true, data: state });
});
