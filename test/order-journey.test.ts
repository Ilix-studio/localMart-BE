/**
 * One order from start to finish over the API, the way the three apps drive it: the customer pays, the shop
 * accepts, packs and marks it ready, the online driver (kept alive by heartbeats) is offered it, accepts,
 * picks it up and delivers it. At each step the right phone gets its alert. Firebase is the one stub: it
 * records what would have been sent. Also the test alert a phone sends itself (`POST /notifications/test`).
 */
import "./helpers/env";

import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it, mock } from "node:test";

import * as firebaseAdmin from "../src/config/firebaseAdmin";
import DeviceToken from "../src/models/DeviceToken";
import Driver from "../src/models/Driver";
import Merchant from "../src/models/Merchant";
import Order from "../src/models/Order";
import * as razorpay from "../src/services/razorpay.service";
import { PROFILE_STATUS, ROLES } from "../src/types/auth.types";
import { DRIVER_AVAILABILITY } from "../src/types/driver.types";
import { toGeoPoint } from "../src/utils/geo";
import { generateToken } from "../src/utils/jwt";
import { Api, startApp } from "./helpers/app";
import { connect, disconnect, makeCustomer, makeListing, makeMerchant, makeProduct, resetDatabase } from "./helpers/db";

let api: Api;
before(async () => {
  await connect();
  api = await startApp();
});
after(async () => {
  await api.close();
  await disconnect();
});

/** Every alert Firebase was asked to send, one row per device. */
let sent: { token: string; type: string; title: string; orderId?: string }[] = [];
const DEAD = "messaging/registration-token-not-registered";

const fakeMessaging = {
  sendEachForMulticast: async ({ tokens, notification, data }: { tokens: string[]; notification: { title: string }; data: Record<string, string> }) => {
    // A token starting "dead-" is one FCM no longer knows (an uninstalled app).
    const responses = tokens.map((token) =>
      token.startsWith("dead-") ? { success: false, error: { code: DEAD } } : { success: true },
    );
    for (const token of tokens.filter((t) => !t.startsWith("dead-"))) {
      sent.push({ token, type: data.type, title: notification.title, orderId: data.orderId });
    }
    const successCount = responses.filter((r) => r.success).length;
    return { successCount, failureCount: tokens.length - successCount, responses };
  },
};

let orderSeq = 0;
beforeEach(async () => {
  mock.restoreAll();
  await resetDatabase();
  sent = [];
  mock.method(firebaseAdmin, "getFirebaseMessaging", () => fakeMessaging);
  mock.method(razorpay, "createRazorpayOrder", async ({ amountPaise }: { amountPaise: number }) => ({
    id: `order_Journey${++orderSeq}`,
    amount: amountPaise,
    currency: "INR",
  }));
});

/** Alerts go out after the reply (fire-and-forget), so wait for them instead of sleeping a fixed time. */
const until = async (what: string, check: () => boolean | Promise<boolean>) => {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

const typesFor = (token: string) => sent.filter((s) => s.token === token).map((s) => s.type);
const alerted = (token: string, type: string) => () => typesFor(token).includes(type);

const shopAt = { lat: 26.1445, lng: 91.7362 }; // Guwahati
const nearShop = { lat: 26.145, lng: 91.737 };

const makeOfflineDriver = async () => {
  const driver = await Driver.create({
    name: "Rider",
    email: `rider-${randomUUID().slice(0, 8)}@test.local`,
    profileStatus: PROFILE_STATUS.APPROVED,
    isAvailable: false,
    availabilityStatus: DRIVER_AVAILABILITY.OFFLINE,
  });
  return { id: driver._id, token: generateToken({ id: driver._id, role: ROLES.DRIVER }) };
};

const registerPhone = (token: string, deviceToken: string) =>
  api.call("POST", "/notifications/token", { token, body: { token: deviceToken, platform: "android" } });

describe("an order from checkout to the door", () => {
  it("moves customer -> shop -> driver -> delivered, and each phone gets its alerts", async () => {
    // The people and their phones.
    await makeProduct({ productId: "onion", price: 45, stockCount: 0 });
    const shop = await makeMerchant({ name: "Daily Grocer" });
    await Merchant.updateOne({ _id: shop.id }, { $set: { location: toGeoPoint(shopAt) } });
    await makeListing(shop.id, "onion", { price: 40, stockCount: 5 });
    const shopper = await makeCustomer();
    const rider = await makeOfflineDriver();
    assert.equal((await registerPhone(shopper.token, "phone-customer")).status, 200);
    assert.equal((await registerPhone(shop.token, "phone-shop")).status, 200);
    assert.equal((await registerPhone(rider.token, "phone-driver")).status, 200);

    // The driver goes online and the app's heartbeat keeps them there, reporting where they are.
    const online = await api.call("PATCH", "/drivers/me/online", { token: rider.token, body: { online: true } });
    assert.equal(online.body.data.online, true);
    const beat = await api.call("POST", "/drivers/me/heartbeat", { token: rider.token, body: nearShop });
    assert.equal(beat.status, 200);
    assert.equal(beat.body.data.online, true);

    // 1. The customer buys and pays.
    assert.equal((await api.call("POST", "/cart/items", { token: shopper.token, body: { productId: "onion" } })).status, 200);
    const started = await api.call("POST", "/cart/checkout", { token: shopper.token, body: { addressId: shopper.addressId } });
    assert.equal(started.status, 201);
    const { id: paymentId, razorpay: rzp } = started.body.data.payment;
    const paid = await api.call("POST", `/payments/${paymentId}/verify`, {
      token: shopper.token,
      body: {
        razorpay_order_id: rzp.orderId,
        razorpay_payment_id: "pay_Journey1",
        razorpay_signature: createHmac("sha256", "razorpay-test-secret").update(`${rzp.orderId}|pay_Journey1`).digest("hex"),
      },
    });
    assert.equal(paid.status, 200);
    const [order] = paid.body.data.orders;
    assert.equal(order.status, "placed");
    await until("the shop's new-order alert", alerted("phone-shop", "order.placed"));
    await until("the customer's payment alert", alerted("phone-customer", "order.payment_confirmed"));
    assert.equal(sent.find((s) => s.token === "phone-shop")?.orderId, order.id, "tapping it opens this order");

    // 2. The shop accepts, packs and marks it ready; the customer hears each step.
    const move = (status: string) =>
      api.call("PATCH", `/merchants/me/orders/${order.id}/status`, { token: shop.token, body: { status } });
    for (const [status, event] of [
      ["accepted", "order.accepted"],
      ["packing", "order.packing"],
      ["ready", "order.ready"],
    ]) {
      assert.equal((await move(status)).status, 200, status);
      await until(`the customer's ${event} alert`, alerted("phone-customer", event));
    }

    // 3. Ready: the nearest online driver is offered it and their phone rings.
    await until("the driver's offer alert", alerted("phone-driver", "delivery.offer"));
    const offered = await api.call("GET", "/drivers/me/deliveries", { token: rider.token });
    const offer = offered.body.data.deliveries.find((d: { id: string }) => d.id === order.id);
    assert.equal(offer?.stage, "offered");

    // 4. The driver accepts, picks up and delivers; the customer hears each step.
    const advance = () => api.call("POST", `/drivers/me/deliveries/${order.id}/advance`, { token: rider.token });
    for (const [stage, event] of [
      ["accepted", "order.driver_assigned"],
      ["picked_up", "order.out_for_delivery"],
      ["delivered", "order.delivered"],
    ]) {
      const r = await advance();
      assert.equal(r.status, 200, stage);
      assert.equal(r.body.data.stage, stage);
      await until(`the customer's ${event} alert`, alerted("phone-customer", event));
    }

    const done = await Order.findById(order.id).orFail();
    assert.equal(done.status, "delivered");
    assert.equal(done.driverId, rider.id);
    const free = await Driver.findById(rider.id).orFail();
    assert.equal(free.availabilityStatus, DRIVER_AVAILABILITY.ONLINE, "free for the next delivery");
    assert.equal(free.currentOrderId ?? null, null);

    // Each phone got its own alerts and nobody else's, once each.
    assert.deepEqual(typesFor("phone-customer"), [
      "order.payment_confirmed",
      "order.accepted",
      "order.packing",
      "order.ready",
      "order.driver_assigned",
      "order.out_for_delivery",
      "order.delivered",
    ]);
    assert.deepEqual(typesFor("phone-shop"), ["order.placed"]);
    assert.deepEqual(typesFor("phone-driver"), ["delivery.offer"]);

    // The customer's in-app list holds the same story.
    const list = await api.call("GET", "/customers/me/notifications", { token: shopper.token });
    assert.equal(list.body.data.items.length, 7);
    assert.equal(list.body.data.unread, 7);
  });
});

describe("test alert", () => {
  it("sends to the caller's own phones only and says how many took it", async () => {
    const shop = await makeMerchant();
    const other = await makeMerchant();
    await registerPhone(shop.token, "shop-phone-1");
    await registerPhone(other.token, "other-phone");

    const r = await api.call("POST", "/notifications/test", { token: shop.token });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data, { devices: 1, sent: 1, failed: 0, errors: [] });
    assert.deepEqual(sent.map((s) => [s.token, s.type]), [["shop-phone-1", "test"]]);
  });

  it("with no phone registered, says so rather than claiming it sent", async () => {
    const customer = await makeCustomer();
    const r = await api.call("POST", "/notifications/test", { token: customer.token });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data, { devices: 0, sent: 0, failed: 0, errors: [] });
    assert.equal(sent.length, 0);
  });

  it("reports what Firebase refused and drops a dead token", async () => {
    const rider = await makeOfflineDriver();
    await registerPhone(rider.token, "dead-old-install");
    await registerPhone(rider.token, "rider-phone");

    const r = await api.call("POST", "/notifications/test", { token: rider.token });
    assert.deepEqual(r.body.data, { devices: 2, sent: 1, failed: 1, errors: [DEAD] });
    assert.equal(await DeviceToken.countDocuments({ token: "dead-old-install" }), 0);
    assert.equal(await DeviceToken.countDocuments({ token: "rider-phone" }), 1);
  });

  it("answers 503 when Firebase isn't set up on the server", async () => {
    mock.restoreAll();
    mock.method(firebaseAdmin, "getFirebaseMessaging", () => {
      throw new Error("Firebase Admin is not initialized — check the FIREBASE_* env vars.");
    });
    const shop = await makeMerchant();
    await registerPhone(shop.token, "shop-phone");
    const r = await api.call("POST", "/notifications/test", { token: shop.token });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, "UNAVAILABLE");
  });

  it("needs a sign-in", async () => {
    assert.equal((await api.call("POST", "/notifications/test")).status, 401);
  });
});
