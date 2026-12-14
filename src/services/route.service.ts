import type { LatLng } from "../types/geo.types";
import { ORDER_STATUS } from "../types/order.types";
import { haversineMeters } from "../utils/geo";
import { istHour } from "../utils/indiaTime";

/**
 * Delivery route estimates: how far a delivery has left to go, how long it
 * will take, and which waiting delivery a driver can finish soonest.
 *
 * No road-routing service sits behind this. A leg's road distance is the
 * straight line (haversine) times a detour factor, and its time is that
 * distance at the average two-wheeler speed for the hour in India. Stops add
 * fixed minutes, and a driver who reaches the shop before the order is packed
 * waits for it. Turn-by-turn directions are left to Google Maps
 * (`navigationUrl`), which is given the exact coordinates and finds the
 * actual shortest road.
 *
 * To use real road data (Google Routes, a self-hosted OSRM), replace
 * `estimateLeg` and keep its result shape; nothing else needs to change.
 */

/** Road distance over straight-line distance. Short hops in town detour the most. */
export const detourFactor = (straightM: number): number =>
  straightM < 1_000 ? 1.45 : straightM < 5_000 ? 1.35 : 1.25;

/**
 * Average two-wheeler speed in town, km/h, for each hour of the day in India:
 * slowest in the morning (8 to 11) and evening (17 to 21) rush, quickest at night.
 */
const SPEED_KMH_BY_HOUR = [
  28, 28, 28, 28, 28, 26, 24, 22, // 00:00 to 07:59
  16, 16, 16, 20, 20, 20, 20, 20, // 08:00 to 15:59
  18, 15, 15, 15, 15, 20, 24, 26, // 16:00 to 23:59
];

/** Minutes at the shop to park, collect and check the order. */
export const PICKUP_MINUTES = 3;
/** Minutes at the house to find the door and hand the order over. */
export const HANDOVER_MINUTES = 4;

/** Minutes until the shop has the order packed, from the status it is in now. */
const PACKING_MINUTES: Partial<Record<string, number>> = {
  [ORDER_STATUS.PLACED]: 15,
  [ORDER_STATUS.ACCEPTED]: 10,
  [ORDER_STATUS.PACKING]: 5,
};

/** Statuses with no trip left: finished, refused, or never paid for. */
const NO_TRIP = new Set<string>([
  ORDER_STATUS.DELIVERED,
  ORDER_STATUS.REJECTED,
  ORDER_STATUS.AWAITING_PAYMENT,
  ORDER_STATUS.CANCELLED,
]);

export interface Leg {
  /** Straight-line metres. */
  straightM: number;
  /** Estimated road metres. */
  roadM: number;
  minutes: number;
}

/** One leg of a trip, leaving at `departAt` (the hour sets the speed). */
export const estimateLeg = (from: LatLng, to: LatLng, departAt: Date): Leg => {
  const straightM = haversineMeters(from, to);
  const roadM = straightM * detourFactor(straightM);
  const metresPerMinute = (SPEED_KMH_BY_HOUR[istHour(departAt)] * 1000) / 60;
  return { straightM, roadM, minutes: roadM === 0 ? 0 : Math.max(1, Math.ceil(roadM / metresPerMinute)) };
};

export interface TripInput {
  /** The order's status: whether the driver still has to collect it, and how long packing has left. */
  status: string;
  shop: LatLng | null;
  home: LatLng | null;
  /** Where the driver is now, when the app sent it. */
  driver?: LatLng | null;
  now?: Date;
}

export interface Trip {
  /** Driver to shop: before pickup, and only when the driver's position is known. */
  toShop?: Leg;
  /** On to the customer: from the shop, or from the driver once they carry the order. */
  toHome: Leg;
  /** Minutes from now until the customer has the order. */
  etaMinutes: number;
}

/**
 * The trip still ahead for one order, or null when there is none or the shop
 * or the house has no position.
 *
 * Before pickup: driver to shop, a wait there if packing isn't done, a pickup
 * stop, then on to the house. Without the driver's position the trip starts
 * at the shop, as if a driver were already waiting there.
 * After pickup: driver to house, or shop to house when the driver's position
 * isn't known.
 */
export const planTrip = ({ status, shop, home, driver, now = new Date() }: TripInput): Trip | null => {
  if (NO_TRIP.has(status) || !home) return null;

  if (status === ORDER_STATUS.OUT_FOR_DELIVERY) {
    const from = driver ?? shop;
    if (!from) return null;
    const toHome = estimateLeg(from, home, now);
    return { toHome, etaMinutes: toHome.minutes + HANDOVER_MINUTES };
  }

  if (!shop) return null;
  const toShop = driver ? estimateLeg(driver, shop, now) : undefined;
  const leavesShopIn = Math.max(toShop?.minutes ?? 0, PACKING_MINUTES[status] ?? 0) + PICKUP_MINUTES;
  const toHome = estimateLeg(shop, home, new Date(now.getTime() + leavesShopIn * 60_000));
  return {
    ...(toShop ? { toShop } : {}),
    toHome,
    etaMinutes: leavesShopIn + toHome.minutes + HANDOVER_MINUTES,
  };
};

const roadM = (trip: Trip): number => (trip.toShop?.roadM ?? 0) + trip.toHome.roadM;

/**
 * Puts the delivery a driver can finish soonest first: least time to the
 * customer's door, then least road distance. Deliveries without a trip keep
 * their order, after the rest.
 */
export const rankByTrip = <T>(items: T[], tripOf: (item: T) => Trip | null): T[] =>
  items
    .map((item, index) => ({ item, index, trip: tripOf(item) }))
    .sort((a, b) => {
      if (a.trip && b.trip) {
        return a.trip.etaMinutes - b.trip.etaMinutes || roadM(a.trip) - roadM(b.trip) || a.index - b.index;
      }
      return (a.trip ? -1 : b.trip ? 1 : 0) || a.index - b.index;
    })
    .map(({ item }) => item);

/** Opens turn-by-turn directions in Google Maps to `to` on a two-wheeler, from wherever the phone is. */
export const navigationUrl = ({ lat, lng }: LatLng): string =>
  `https://www.google.com/maps/dir/?${new URLSearchParams({
    api: "1",
    destination: `${lat},${lng}`,
    travelmode: "two-wheeler",
    dir_action: "navigate",
  })}`;

export interface LegDto {
  /** Estimated road kilometres, to one decimal. */
  km: number;
  minutes: number;
}

export interface TripDto {
  toShop?: LegDto;
  toCustomer: LegDto;
  etaMinutes: number;
}

const toLegDto = (leg: Leg): LegDto => ({ km: Math.round(leg.roadM / 100) / 10, minutes: leg.minutes });

export const toTripDto = (trip: Trip): TripDto => ({
  ...(trip.toShop ? { toShop: toLegDto(trip.toShop) } : {}),
  toCustomer: toLegDto(trip.toHome),
  etaMinutes: trip.etaMinutes,
});
