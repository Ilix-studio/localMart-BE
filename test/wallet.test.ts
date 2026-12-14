/** Wallets: delivered money is held 48 h, then available, then paid by an admin; never sent at delivery. */
import "./helpers/env";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import Driver from "../src/models/Driver";
import Order from "../src/models/Order";
import WalletEntry from "../src/models/WalletEntry";
import { creditDeliveredOrder, releaseDueEntries } from "../src/services/wallet.service";
import { PROFILE_STATUS, ROLES } from "../src/types/auth.types";
import { ORDER_STATUS } from "../src/types/order.types";
import { generateToken } from "../src/utils/jwt";
import { Api, startApp } from "./helpers/app";
import { connect, disconnect, makeAdmin, makeCustomer, makeMerchant, resetDatabase } from "./helpers/db";

let api: Api;
let n = 0;
before(async () => {
  await connect();
  api = await startApp();
});
after(async () => {
  await api.close();
  await disconnect();
});
beforeEach(resetDatabase);

const HOUR = 3_600_000;

const makeDriver = async () => {
  const d = await Driver.create({
    name: "Test Driver",
    email: `d${++n}@test.local`,
    profileStatus: PROFILE_STATUS.APPROVED,
  });
  return { id: d._id, token: generateToken({ id: d._id, role: ROLES.DRIVER }) };
};

const deliveredOrder = async (merchantId: string, driverId: string, deliveredAt = new Date()) => {
  const c = await makeCustomer();
  return Order.create({
    number: ++n,
    customerId: c.id,
    merchantId,
    driverId,
    addressLabel: "Home",
    addressLine1: "1 Test Road",
    addressCity: "Guwahati",
    addressState: "Assam",
    addressPincode: "781001",
    paymentMethod: "razorpay",
    total: 120,
    driverPayout: 45,
    status: ORDER_STATUS.DELIVERED,
    deliveredAt,
    items: [{ productId: "p1", name: "Onion", price: 50, quantity: 2 }],
  });
};

describe("wallets", () => {
  it("holds a delivered order's money for 48 hours in both wallets, and credits only once", async () => {
    const m = await makeMerchant();
    const d = await makeDriver();
    const order = await deliveredOrder(m.id, d.id);

    await creditDeliveredOrder(order._id);
    await creditDeliveredOrder(order._id);
    assert.equal(await WalletEntry.countDocuments({}), 2);

    const shop = await api.call("GET", "/merchants/me/wallet", { token: m.token });
    assert.equal(shop.status, 200);
    assert.equal(shop.body.data.held, 100);
    assert.equal(shop.body.data.available, 0);
    assert.equal(shop.body.data.holdHours, 48);

    const driver = await api.call("GET", "/drivers/me/wallet", { token: d.token });
    assert.equal(driver.body.data.held, 45);
  });

  it("releases an earning only after the hold, and never earlier", async () => {
    const m = await makeMerchant();
    const d = await makeDriver();
    const old = await deliveredOrder(m.id, d.id, new Date(Date.now() - 49 * HOUR));
    const recent = await deliveredOrder(m.id, d.id, new Date(Date.now() - 47 * HOUR));
    await creditDeliveredOrder(old._id);
    await creditDeliveredOrder(recent._id);

    assert.equal(await releaseDueEntries(), 2, "the 49-hour-old order's two entries");
    const shop = await api.call("GET", "/merchants/me/wallet", { token: m.token });
    assert.equal(shop.body.data.available, 100);
    assert.equal(shop.body.data.held, 100);
  });

  it("does not credit an order that isn't delivered", async () => {
    const m = await makeMerchant();
    const d = await makeDriver();
    const order = await deliveredOrder(m.id, d.id);
    await Order.updateOne({ _id: order._id }, { $set: { status: ORDER_STATUS.OUT_FOR_DELIVERY } });
    await creditDeliveredOrder(order._id);
    assert.equal(await WalletEntry.countDocuments({}), 0);
  });

  it("lets an admin record the payout once, and only for released money", async () => {
    const m = await makeMerchant();
    const d = await makeDriver();
    const admin = await makeAdmin();
    await creditDeliveredOrder((await deliveredOrder(m.id, d.id, new Date(Date.now() - 49 * HOUR)))._id);
    await creditDeliveredOrder((await deliveredOrder(m.id, d.id))._id);

    const owed = await api.call("GET", "/admin/wallets/owed", { token: admin.token });
    assert.deepEqual(owed.body.data.map((o: any) => [o.ownerType, o.available]).sort(), [["driver", 45], ["merchant", 100]]);

    const pay = await api.call("POST", "/admin/wallets/payouts", { token: admin.token, body: { ownerType: "merchant", ownerId: m.id, reference: "UTR1" } });
    assert.equal(pay.status, 201);
    assert.equal(pay.body.data.paid, 100);

    const again = await api.call("POST", "/admin/wallets/payouts", { token: admin.token, body: { ownerType: "merchant", ownerId: m.id, reference: "UTR2" } });
    assert.equal(again.status, 400, "nothing left that is available");

    const shop = await api.call("GET", "/merchants/me/wallet", { token: m.token });
    assert.equal(shop.body.data.paid, 100);
    assert.equal(shop.body.data.held, 100, "the recent delivery is still held");
  });

  it("keeps one partner out of another's wallet, and out of the admin routes", async () => {
    const m = await makeMerchant();
    const d = await makeDriver();
    await creditDeliveredOrder((await deliveredOrder(m.id, d.id))._id);
    const other = await makeMerchant();
    assert.equal((await api.call("GET", "/merchants/me/wallet", { token: other.token })).body.data.held, 0);
    assert.equal((await api.call("GET", "/admin/wallets/owed", { token: m.token })).status, 403);
  });
});
