/** Deleting a customer account: what goes, what stays, and when it is refused. */
import "./helpers/env";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import Address from "../src/models/Address";
import Customer from "../src/models/Customer";
import Order from "../src/models/Order";
import { ORDER_STATUS } from "../src/types/order.types";
import { Api, startApp } from "./helpers/app";
import { connect, disconnect, makeCustomer, resetDatabase } from "./helpers/db";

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

let number = 0;
const makeOrder = (customerId: string, status: string) =>
  Order.create({
    number: ++number,
    customerId,
    addressLabel: "Home",
    addressLine1: "1 Test Road",
    addressCity: "Guwahati",
    addressState: "Assam",
    addressPincode: "781001",
    addressLocation: { type: "Point", coordinates: [91.75, 26.17] },
    paymentMethod: "razorpay",
    total: 100,
    status,
    items: [{ productId: "p1", name: "Onion", price: 50, quantity: 2 }],
  });

describe("DELETE /customers/me", () => {
  it("removes the profile and addresses, and strips the address off past orders", async () => {
    const c = await makeCustomer();
    const order = await makeOrder(c.id, ORDER_STATUS.DELIVERED);

    const res = await api.call("DELETE", "/customers/me", { token: c.token });

    assert.equal(res.status, 200);
    assert.equal(await Customer.exists({ _id: c.id }), null);
    assert.equal(await Address.countDocuments({ customerId: c.id }), 0);
    const kept = await Order.findById(order._id).lean();
    assert.ok(kept);
    assert.equal(kept.total, 100);
    assert.equal(kept.addressLine1, "Removed");
    assert.equal(kept.addressLocation, null);
    assert.equal(kept.addressPincode, "781001");
  });

  it("cancels an unpaid checkout", async () => {
    const c = await makeCustomer();
    const order = await makeOrder(c.id, ORDER_STATUS.AWAITING_PAYMENT);

    assert.equal((await api.call("DELETE", "/customers/me", { token: c.token })).status, 200);
    assert.equal((await Order.findById(order._id).lean())?.status, ORDER_STATUS.CANCELLED);
  });

  it("refuses while an order is with a shop or a driver, and deletes nothing", async () => {
    const c = await makeCustomer();
    await makeOrder(c.id, ORDER_STATUS.OUT_FOR_DELIVERY);

    const res = await api.call("DELETE", "/customers/me", { token: c.token });

    assert.equal(res.status, 409);
    assert.ok(await Customer.exists({ _id: c.id }));
    assert.equal(await Address.countDocuments({ customerId: c.id }), 1);
  });

  it("needs a signed-in customer", async () => {
    assert.equal((await api.call("DELETE", "/customers/me")).status, 401);
  });
});
