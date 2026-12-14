/**
 * Device tokens: who a push reaches after a logout or an account switch on one phone.
 */
import "./helpers/env";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import DeviceToken from "../src/models/DeviceToken";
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

const register = (token: string, fcm: string, body: object = {}) =>
  api.call("POST", "/notifications/token", { token, body: { token: fcm, ...body } });
const unregister = (token: string, fcm: string) => api.call("DELETE", "/notifications/token", { token, body: { token: fcm } });
const ownerOf = async (fcm: string) => DeviceToken.findOne({ token: fcm }).lean<any>();

describe("device tokens", () => {
  it("logging out removes the device from that account, and only that account can do it", async () => {
    const a = await makeMerchant({ name: "A" });
    const b = await makeMerchant({ name: "B" });
    assert.equal((await register(a.token, "fcm-phone-1")).status, 200);
    assert.equal((await ownerOf("fcm-phone-1")).merchantId, a.id);

    // B can't remove A's device.
    await unregister(b.token, "fcm-phone-1");
    assert.equal((await ownerOf("fcm-phone-1")).merchantId, a.id);

    await unregister(a.token, "fcm-phone-1");
    assert.equal(await ownerOf("fcm-phone-1"), null, "gone: A's alerts no longer reach this phone");
  });

  it("switching accounts on one phone moves the token; the old account can't take it back or remove the new one's", async () => {
    const a = await makeMerchant({ name: "A" });
    const b = await makeMerchant({ name: "B" });
    await register(a.token, "fcm-shared");
    await register(b.token, "fcm-shared"); // B signs in on the same phone
    const row = await ownerOf("fcm-shared");
    assert.equal(row.merchantId, b.id);

    // A (still holding an old session elsewhere) tries to remove it: nothing happens.
    await unregister(a.token, "fcm-shared");
    assert.equal((await ownerOf("fcm-shared")).merchantId, b.id);
    assert.equal(await DeviceToken.countDocuments({ merchantId: a.id }), 0, "A has no device left to alert");
  });

  it("a customer's device is kept apart from shops' and a refreshed token replaces the old one", async () => {
    const shopper = await makeCustomer();
    const shop = await makeMerchant({ name: "S" });
    assert.equal((await register(shopper.token, "fcm-c-1", { deviceId: "phone-9", platform: "android" })).status, 200);
    await register(shopper.token, "fcm-c-2", { deviceId: "phone-9", platform: "android" });
    assert.equal(await ownerOf("fcm-c-1"), null, "the refreshed token replaced the old one");
    assert.equal((await ownerOf("fcm-c-2")).customerId, shopper.id);
    assert.equal((await ownerOf("fcm-c-2")).merchantId, null);
    assert.equal((await register(shop.token, "fcm-s-1")).status, 200);
    assert.equal(await DeviceToken.countDocuments({ customerId: shopper.id }), 1);
  });

  it("refuses a missing or oversized token", async () => {
    const a = await makeMerchant({ name: "A" });
    assert.equal((await register(a.token, "")).status, 400);
    assert.equal((await register(a.token, "x".repeat(5000))).status, 400);
  });
});

describe("customer order notifications", () => {
  it("records each event once, counts the unread, and marks them read", async () => {
    const { tellOrder } = await import("../src/services/customerNotice.service");
    const shopper = await makeCustomer();
    const other = await makeCustomer();
    await tellOrder(shopper.id, "order-1", 7, "order.accepted");
    await tellOrder(shopper.id, "order-1", 7, "order.accepted"); // a duplicate event: not recorded again
    await tellOrder(shopper.id, "order-1", 7, "order.delivered");
    await tellOrder(other.id, "order-9", 9, "order.accepted");

    const list = await api.call("GET", "/customers/me/notifications", { token: shopper.token });
    assert.equal(list.status, 200);
    assert.equal(list.body.data.items.length, 2);
    assert.equal(list.body.data.unread, 2);
    assert.equal(list.body.data.items[0].orderId, "order-1");

    const one = list.body.data.items[0].id;
    await api.call("POST", "/customers/me/notifications/read", { token: shopper.token, body: { ids: [one] } });
    assert.equal((await api.call("GET", "/customers/me/notifications", { token: shopper.token })).body.data.unread, 1);

    // Another customer can't mark this customer's notifications read.
    await api.call("POST", "/customers/me/notifications/read", { token: other.token, body: { ids: [list.body.data.items[1].id] } });
    assert.equal((await api.call("GET", "/customers/me/notifications", { token: shopper.token })).body.data.unread, 1);

    await api.call("POST", "/customers/me/notifications/read", { token: shopper.token, body: { all: true } });
    assert.equal((await api.call("GET", "/customers/me/notifications", { token: shopper.token })).body.data.unread, 0);
  });
});
