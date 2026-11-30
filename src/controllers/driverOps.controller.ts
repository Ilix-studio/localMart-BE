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
import { AuthedRequest } from "../types/auth.types";
import type { LatLng } from "../types/geo.types";
import { DRIVER_ACTIVE_STATUSES, ORDER_STATUS } from "../types/order.types";
import { fromGeoPoint, parseLatLng } from "../utils/geo";

/**
 * Where a delivery is, as the driver sees it. It folds the order status and
 * the assignment into one value:
 *   available  ready, nobody has it
 *   accepted   ready, this driver has it but hasn't collected
 *   picked_up  out for delivery
 *   delivered  done
 */
export type DeliveryStage = "available" | "accepted" | "picked_up" | "delivered";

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

const stageOf = (order: OrderWithItems): DeliveryStage => {
  if (order.status === ORDER_STATUS.DELIVERED) return "delivered";
  if (order.status === ORDER_STATUS.OUT_FOR_DELIVERY) return "picked_up";
  return order.driverId ? "accepted" : "available";
};

/** What every delivery shows, with or without positions. */
const deliveryFields = (order: OrderWithItems, stage: DeliveryStage) => ({
  id: order.id,
  number: order.number,
  stage,
  shopName: order.merchant?.shopName ?? order.merchant?.name ?? "Shop",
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

const toDeliveryDto = (order: OrderWithItems, trip = tripOf(order, null)): DeliveryDto => {
  const stage = stageOf(order);
  const shop = shopAt(order);
  // A door is the customer's home: only the driver taking the order there gets its exact position.
  const door = stage === "accepted" || stage === "picked_up" ? doorAt(order) : null;
  return {
    ...deliveryFields(order, stage),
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

    const [driver, orders] = await Promise.all([
      Driver.findOne({ _id: driverId }, { isAvailable: 1 }).orFail().lean<{ isAvailable: boolean }>(),
      findOrdersWithDetails(
        {
          $or: [
            { status: ORDER_STATUS.READY, driverId: null },
            { driverId, status: { $in: [...DRIVER_ACTIVE_STATUSES, ORDER_STATUS.DELIVERED] } },
          ],
        },
        { limit: 100 },
      ),
    ]);

    const driverAt = parseLatLng(req.query.lat, req.query.lng);
    const now = new Date();
    const planned = orders.map((order) => ({ order, trip: tripOf(order, driverAt, now) }));
    const waiting = planned.filter(({ order }) => stageOf(order) === "available");
    const others = planned.filter(({ order }) => stageOf(order) !== "available");
    const ordered = [...(driverAt ? rankByTrip(waiting, ({ trip }) => trip) : waiting), ...others];

    res.status(200).json({
      success: true,
      data: {
        online: driver.isAvailable,
        deliveries: ordered.map(({ order, trip }) => toDeliveryDto(order, trip)),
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

    const driver = await Driver.findOneAndUpdate(
      { _id: driverId },
      { $set: { isAvailable: req.body.online } },
      { returnDocument: "after", projection: { isAvailable: 1 } },
    )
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
          { status: 1, driverId: 1 },
          { session: tx },
        ).lean<Pick<Doc<IOrder>, "_id" | "status" | "driverId">>();
        if (!order) return { error: [404, "Delivery not found"] };

        const mine = order.driverId === driverId;
        let where: QueryFilter<Doc<IOrder>>;
        let data: Partial<Pick<IOrder, "driverId" | "status" | "deliveredAt">>;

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

          // Claimed only if nobody else got there first.
          where = { _id: id, status: ORDER_STATUS.READY, driverId: null };
          data = { driverId };
        } else if (mine && order.status === ORDER_STATUS.READY) {
          // accepted -> picked_up
          where = { _id: id, driverId, status: ORDER_STATUS.READY };
          data = { status: ORDER_STATUS.OUT_FOR_DELIVERY };
        } else if (mine && order.status === ORDER_STATUS.OUT_FOR_DELIVERY) {
          // picked_up -> delivered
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

    logger.info(`Delivery ${result.order.number} -> ${stageOf(result.order)} (driver ${driverId})`);
    res.status(200).json({ success: true, data: toDeliveryDto(result.order) });
  },
);
