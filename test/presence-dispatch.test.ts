/**
 * Driver presence (heartbeat expiry) and dispatch (one driver at a time, nearest first, reject and timeout
 * pass it on, one owner per order). Runs against the real app and database; nothing is stubbed.
 */
import "./helpers/env";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";

import Driver from "../src/models/Driver";
import Merchant from "../src/models/Merchant";
import Order from "../src/models/Order";
import { expireOffers, offerOrder } from "../src/services/dispatch.service";
import { createOrders } from "../src/services/order.service";
import { expireStaleDrivers } from "../src/services/presence.service";
import { PROFILE_STATUS, ROLES } from "../src/types/auth.types";
import { DRIVER_AVAILABILITY, type DriverAvailability } from "../src/types/driver.types";
import type { LatLng } from "../src/types/geo.types";
import { ORDER_STATUS } from "../src/types/order.types";
import { toGeoPoint } from "../src/utils/geo";
import { generateToken } from "../src/utils/jwt";
import { Api, startApp } from "./helpers/app";
import { connect, disconnect, makeCustomer, makeMerchant, resetDatabase } from "./helpers/db";

let api: Api;
before(async () => {
  await connect();
  api = await startApp();
});
after(async () => {
  await api.close();
  await disconnect();
});
beforeEach(resetDatabase);

const shopAt: LatLng = { lat: 26.1445, lng: 91.7362 }; // Guwahati
const near: LatLng = { lat: 26.1450, lng: 91.7370 };
const far: LatLng = { lat: 26.2000, lng: 91.8000 };

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

const makeDriver = async ({
  at = near,
  heartbeatAgo = 5,
  online = true,
  status = DRIVER_AVAILABILITY.ONLINE,
  approved = true,
}: { at?: LatLng; heartbeatAgo?: number; online?: boolean; status?: DriverAvailability; approved?: boolean } = {}) => {
  const driver = await Driver.create({
    name: "Driver",
    email: `d-${randomUUID().slice(0, 8)}@test.local`,
    profileStatus: approved ? PROFILE_STATUS.APPROVED : PROFILE_STATUS.PENDING_DOCUMENTS,
    isAvailable: online,
    availabilityStatus: status,
    lastHeartbeatAt: ago(heartbeatAgo),
    location: toGeoPoint(at),
    locationAt: ago(heartbeatAgo),
  });
  return { id: driver._id, token: generateToken({ id: driver._id, role: ROLES.DRIVER }) };
};

const readyOrder = async () => {
  const shopper = await makeCustomer();
  const shop = await makeMerchant({ name: "Shop" });
  await Merchant.updateOne({ _id: shop.id }, { $set: { location: toGeoPoint(shopAt) } });
  const [order] = await createOrders([
    {
      customerId: shopper.id,
      merchantId: shop.id,
      status: ORDER_STATUS.READY,
      addressLabel: "Home",
      addressLine1: "1 Road",
      addressCity: "Guwahati",
      addressState: "Assam",
      addressPincode: "781001",
      addressLocation: toGeoPoint(near),
      paymentMethod: "razorpay",
      total: 80,
      driverPayout: 45,
      items: [{ productId: "onion", variantId: null, name: "Onion", price: 40, quantity: 2, merchantId: shop.id }],
    },
  ]);
  return order.id;
};

const driverRow = (id: string) => Driver.findOne({ _id: id }).lean<any>();
const orderRow = (id: string) => Order.findOne({ _id: id }).lean<any>();

describe("driver presence", () => {
  it("a heartbeat keeps a driver online and records where they are", async () => {
    const d = await makeDriver({ heartbeatAgo: 50 });
    const res = await api.call("POST", "/drivers/me/heartbeat", { token: d.token, body: { lat: far.lat, lng: far.lng } });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.online, true);
    const row = await driverRow(d.id);
    assert.ok(Date.now() - row.lastHeartbeatAt.getTime() < 5000);
    assert.ok(Math.abs(row.location.coordinates[1] - far.lat) < 0.001);
  });

  it("sets a silent driver offline, keeps a recent one, and never touches one carrying a delivery", async () => {
    const silent = await makeDriver({ heartbeatAgo: 120 });
    const recent = await makeDriver({ heartbeatAgo: 20 });
    const carrier = await makeDriver({ heartbeatAgo: 300, status: DRIVER_AVAILABILITY.BUSY });
    const orderId = await readyOrder();
    await Order.updateOne({ _id: orderId }, { $set: { driverId: carrier.id } });

    assert.equal(await expireStaleDrivers(), 1);
    assert.equal((await driverRow(silent.id)).isAvailable, false);
    assert.equal((await driverRow(silent.id)).availabilityStatus, DRIVER_AVAILABILITY.OFFLINE);
    assert.equal((await driverRow(recent.id)).isAvailable, true);
    assert.equal((await driverRow(carrier.id)).isAvailable, true, "an active delivery is preserved");
    assert.equal((await orderRow(orderId)).driverId, carrier.id);
    // Idempotent: nothing more to do the second time.
    assert.equal(await expireStaleDrivers(), 0);
  });

  it("reconnecting restores presence only when the driver goes online again", async () => {
    const d = await makeDriver({ heartbeatAgo: 120 });
    await expireStaleDrivers();
    const beat = await api.call("POST", "/drivers/me/heartbeat", { token: d.token });
    assert.equal(beat.body.data.online, false, "a heartbeat alone does not resurrect an offline driver");
    const on = await api.call("PATCH", "/drivers/me/online", { token: d.token, body: { online: true } });
    assert.equal(on.body.data.online, true);
    assert.equal((await driverRow(d.id)).availabilityStatus, DRIVER_AVAILABILITY.ONLINE);
  });
});

describe("dispatch", () => {
  it("offers a ready order to the nearest online driver, never to a ghost or a busy driver", async () => {
    const nearDriver = await makeDriver({ at: near });
    await makeDriver({ at: shopAt, heartbeatAgo: 300 }); // closest, but silent
    await makeDriver({ at: shopAt, status: DRIVER_AVAILABILITY.BUSY });
    const farDriver = await makeDriver({ at: far });
    const orderId = await readyOrder();

    assert.equal(await offerOrder(orderId), nearDriver.id);
    assert.equal((await orderRow(orderId)).offeredDriverId, nearDriver.id);
    assert.equal((await driverRow(nearDriver.id)).availabilityStatus, DRIVER_AVAILABILITY.OFFERED);
    assert.equal((await driverRow(farDriver.id)).availabilityStatus, DRIVER_AVAILABILITY.ONLINE);
  });

  it("with no driver to offer, leaves the order open to the pool", async () => {
    await makeDriver({ heartbeatAgo: 400 });
    const orderId = await readyOrder();
    assert.equal(await offerOrder(orderId), null);
    const row = await orderRow(orderId);
    assert.equal(row.offeredDriverId, null);
    assert.equal(row.driverId, null);
  });

  it("a rejection frees that driver, and passes the order to the next, who can't be offered it twice", async () => {
    const first = await makeDriver({ at: near });
    const second = await makeDriver({ at: far });
    const orderId = await readyOrder();
    await offerOrder(orderId);

    const rejected = await api.call("POST", `/drivers/me/deliveries/${orderId}/reject`, { token: first.token });
    assert.equal(rejected.status, 200);
    assert.equal((await orderRow(orderId)).offeredDriverId, second.id);
    assert.equal((await driverRow(first.id)).availabilityStatus, DRIVER_AVAILABILITY.ONLINE);
    assert.ok((await orderRow(orderId)).rejectedDriverIds.includes(first.id));

    // The first driver can't pick it up from the pool either.
    const tryAccept = await api.call("POST", `/drivers/me/deliveries/${orderId}/advance`, { token: first.token });
    assert.equal(tryAccept.status, 409);
  });

  it("an offer nobody answers lapses and moves on", async () => {
    const first = await makeDriver({ at: near });
    const second = await makeDriver({ at: far });
    const orderId = await readyOrder();
    await offerOrder(orderId);
    await Order.updateOne({ _id: orderId }, { $set: { offerExpiresAt: ago(1) } });

    assert.equal(await expireOffers(), 1);
    assert.equal((await orderRow(orderId)).offeredDriverId, second.id);
    assert.equal((await driverRow(first.id)).availabilityStatus, DRIVER_AVAILABILITY.ONLINE);
  });

  it("when two drivers race for an open order only one gets it", async () => {
    const a = await makeDriver();
    const b = await makeDriver();
    const orderId = await readyOrder(); // no offer made: open to the pool
    const [ra, rb] = await Promise.all([
      api.call("POST", `/drivers/me/deliveries/${orderId}/advance`, { token: a.token }),
      api.call("POST", `/drivers/me/deliveries/${orderId}/advance`, { token: b.token }),
    ]);
    assert.deepEqual([ra.status, rb.status].sort(), [200, 409]);
    const owner = (await orderRow(orderId)).driverId;
    assert.ok([a.id, b.id].includes(owner));
    assert.equal((await driverRow(owner)).availabilityStatus, DRIVER_AVAILABILITY.BUSY);
  });

  it("an unapproved driver can't take a delivery", async () => {
    const d = await makeDriver({ approved: false });
    const orderId = await readyOrder();
    const res = await api.call("POST", `/drivers/me/deliveries/${orderId}/advance`, { token: d.token });
    assert.equal(res.status, 403);
    assert.equal((await orderRow(orderId)).driverId, null);
  });
});
