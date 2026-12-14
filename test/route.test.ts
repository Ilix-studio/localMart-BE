/**
 * The delivery route estimate, the GPS fix check and the shop photo hours.
 * Pure functions: no database.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  detourFactor,
  estimateLeg,
  HANDOVER_MINUTES,
  navigationUrl,
  PICKUP_MINUTES,
  planTrip,
  rankByTrip,
  toTripDto,
} from "../src/services/route.service";
import { isShopPhotoTime } from "../src/services/shop.service";
import { ORDER_STATUS } from "../src/types/order.types";
import { checkFix, haversineMeters } from "../src/utils/geo";

/** One degree of latitude on the mean-radius Earth the haversine uses. */
const METRES_PER_DEGREE_LAT = 111_195.08;

/** `metres` due north of `from`. */
const north = (from: { lat: number; lng: number }, metres: number) => ({
  lat: from.lat + metres / METRES_PER_DEGREE_LAT,
  lng: from.lng,
});

const ulubari = { lat: 26.1766, lng: 91.753 };
/** 13:00 in India (07:30 UTC): the 20 km/h midday speed. */
const midday = new Date("2026-11-27T07:30:00Z");

describe("distance", () => {
  it("haversine matches a degree of latitude", () => {
    assert.ok(Math.abs(haversineMeters({ lat: 0, lng: 0 }, { lat: 1, lng: 0 }) - METRES_PER_DEGREE_LAT) < 1);
    assert.equal(haversineMeters(ulubari, ulubari), 0);
  });

  it("a road detours more on a short hop than a long one", () => {
    assert.equal(detourFactor(500), 1.45);
    assert.equal(detourFactor(3_000), 1.35);
    assert.equal(detourFactor(8_000), 1.25);
  });

  it("a leg is the detoured distance at the speed for that hour in India", () => {
    const leg = estimateLeg(ulubari, north(ulubari, 3_000), midday);
    assert.ok(Math.abs(leg.straightM - 3_000) < 1);
    assert.ok(Math.abs(leg.roadM - 4_050) < 2);
    assert.equal(leg.minutes, 13, "4.05 km at 20 km/h is 12.15 min, rounded up");

    // 18:00 in India (12:30 UTC) is the evening rush, 15 km/h.
    assert.equal(estimateLeg(ulubari, north(ulubari, 3_000), new Date("2026-11-27T12:30:00Z")).minutes, 17);
  });
});

describe("trip", () => {
  const shop = ulubari;
  const home = north(shop, 2_000);
  const driver = north(shop, -1_000);

  it("a ready order: driver to the shop, pickup, on to the door, handover", () => {
    const trip = planTrip({ status: ORDER_STATUS.READY, shop, home, driver, now: midday });
    assert.ok(trip?.toShop);
    assert.equal(trip.toShop.minutes, 5, "1 km straight, 1.35 km road, at 20 km/h");
    assert.equal(trip.toHome.minutes, 9, "2 km straight, 2.7 km road, at 20 km/h");
    assert.equal(trip.etaMinutes, 5 + PICKUP_MINUTES + 9 + HANDOVER_MINUTES);
    assert.deepEqual(toTripDto(trip), {
      toShop: { km: 1.4, minutes: 5 },
      toCustomer: { km: 2.7, minutes: 9 },
      etaMinutes: 21,
    });
  });

  it("a driver who gets to the shop before the order is packed waits for it", () => {
    const trip = planTrip({ status: ORDER_STATUS.PLACED, shop, home, driver, now: midday });
    assert.equal(trip?.etaMinutes, 15 + PICKUP_MINUTES + 9 + HANDOVER_MINUTES, "15 min to accept and pack beats 5 min away");
  });

  it("without the driver's position the trip starts at the shop", () => {
    const trip = planTrip({ status: ORDER_STATUS.READY, shop, home, now: midday });
    assert.equal(trip?.toShop, undefined);
    assert.equal(trip?.etaMinutes, PICKUP_MINUTES + 9 + HANDOVER_MINUTES);
  });

  it("once picked up, only the way to the door is left", () => {
    const fromDriver = planTrip({ status: ORDER_STATUS.OUT_FOR_DELIVERY, shop, home, driver: home, now: midday });
    assert.equal(fromDriver?.toHome.minutes, 0);
    assert.equal(fromDriver?.etaMinutes, HANDOVER_MINUTES);
    const fromShop = planTrip({ status: ORDER_STATUS.OUT_FOR_DELIVERY, shop, home, now: midday });
    assert.equal(fromShop?.etaMinutes, 9 + HANDOVER_MINUTES);
  });

  it("no trip for a finished order, or without both ends", () => {
    assert.equal(planTrip({ status: ORDER_STATUS.DELIVERED, shop, home, driver }), null);
    assert.equal(planTrip({ status: ORDER_STATUS.REJECTED, shop, home }), null);
    assert.equal(planTrip({ status: ORDER_STATUS.READY, shop: null, home, driver }), null);
    assert.equal(planTrip({ status: ORDER_STATUS.READY, shop, home: null, driver }), null);
  });

  it("the delivery a driver can finish soonest comes first; ones without a trip go last, in order", () => {
    const far = { name: "far", shop: north(driver, 6_000) };
    const near = { name: "near", shop: north(driver, 500) };
    const unpinned = { name: "unpinned", shop: null };
    const unpinned2 = { name: "unpinned2", shop: null };
    const ranked = rankByTrip([unpinned, far, unpinned2, near], (d) =>
      planTrip({ status: ORDER_STATUS.READY, shop: d.shop, home, driver, now: midday }),
    );
    assert.deepEqual(ranked.map((d) => d.name), ["near", "far", "unpinned", "unpinned2"]);
  });

  it("navigation opens Google Maps turn-by-turn on a two-wheeler", () => {
    const url = new URL(navigationUrl({ lat: 26.1766, lng: 91.753 }));
    assert.equal(url.origin + url.pathname, "https://www.google.com/maps/dir/");
    assert.equal(url.searchParams.get("api"), "1");
    assert.equal(url.searchParams.get("destination"), "26.1766,91.753");
    assert.equal(url.searchParams.get("travelmode"), "two-wheeler");
    assert.equal(url.searchParams.get("dir_action"), "navigate");
  });
});

describe("GPS fix", () => {
  const good = { lat: "26.1766", lng: "91.753", accuracy: "12" };

  it("is stored as GeoJSON, longitude first", () => {
    assert.deepEqual(checkFix(good, 50), {
      point: { type: "Point", coordinates: [91.753, 26.1766] },
      accuracyM: 12,
    });
  });

  it("is refused when imprecise, faked, outside India or incomplete", () => {
    const refusal = (input: object) => {
      const fix = checkFix(input, 50);
      assert.ok("error" in fix, JSON.stringify(input));
      return fix.error;
    };
    assert.match(refusal({ ...good, accuracy: "80" }), /only accurate to 80 m/);
    assert.match(refusal({ ...good, mocked: "true" }), /mock location/);
    assert.match(refusal({ ...good, mocked: true }), /mock location/);
    assert.match(refusal({ ...good, lat: "0", lng: "0" }), /outside India/);
    assert.match(refusal({ ...good, lat: "51.5", lng: "-0.12" }), /outside India/);
    assert.match(refusal({ lat: "26.1", lng: "91.7" }), /accuracy/);
    assert.match(refusal({ lat: "abc", lng: "91.7", accuracy: "5" }), /lat and lng/);
    assert.match(refusal({ accuracy: "5" }), /lat and lng/);
  });
});

describe("shop photo hours", () => {
  // India is UTC+05:30, so 10:00 IST is 04:30 UTC and 17:00 IST is 11:30 UTC.
  it("open from 10:00 up to 17:00 India time, whatever the server's time zone", () => {
    assert.equal(isShopPhotoTime(new Date("2026-11-27T04:29:59Z")), false, "09:59");
    assert.equal(isShopPhotoTime(new Date("2026-11-27T04:30:00Z")), true, "10:00");
    assert.equal(isShopPhotoTime(new Date("2026-11-27T11:29:59Z")), true, "16:59");
    assert.equal(isShopPhotoTime(new Date("2026-11-27T11:30:00Z")), false, "17:00");
    assert.equal(isShopPhotoTime(new Date("2026-11-27T20:00:00Z")), false, "01:30 next day");
  });
});
