import "./helpers/env";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import Merchant from "../src/models/Merchant";
import Order from "../src/models/Order";
import { assertTransition, canTransition, nextStatuses } from "../src/services/orderTransitions";
import { PROFILE_STATUS } from "../src/types/auth.types";
import { ORDER_STATUS } from "../src/types/order.types";
import { createOrders } from "../src/services/order.service";
import { Api, startApp } from "./helpers/app";
import { connect, disconnect, makeCustomer, makeMerchant, resetDatabase } from "./helpers/db";

describe("order state machine", () => {
  it("allows the normal path, each step only to its actor", () => {
    assert.ok(canTransition("awaiting_payment", "placed", "system"));
    assert.ok(canTransition("placed", "accepted", "merchant"));
    assert.ok(canTransition("accepted", "packing", "merchant"));
    assert.ok(canTransition("packing", "ready", "merchant"));
    assert.ok(canTransition("ready", "out_for_delivery", "driver"));
    assert.ok(canTransition("out_for_delivery", "delivered", "driver"));
    assert.deepEqual(nextStatuses("placed", "merchant").sort(), ["accepted", "rejected"]);
    assert.ok(!canTransition("placed", "accepted", "driver"));
    assert.ok(!canTransition("ready", "out_for_delivery", "merchant"));
  });

  it("refuses the impossible moves", () => {
    for (const [from, to] of [
      ["awaiting_payment", "ready"], // unpaid order -> ready for pickup
      ["awaiting_payment", "accepted"],
      ["cancelled", "accepted"],
      ["delivered", "packing"],
      ["rejected", "accepted"], // a refunded / ended order can't be fulfilled again
      ["placed", "ready"], // skipping steps
      ["packing", "delivered"],
      ["delivered", "out_for_delivery"],
    ]) {
      for (const actor of ["merchant", "driver", "system", "admin"] as const) {
        assert.equal(canTransition(from, to, actor), false, `${from} -> ${to} by ${actor}`);
      }
      assert.throws(() => assertTransition(from, to, "merchant"), /Cannot move an order/);
    }
  });
});

describe("order moves over the API", () => {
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

  const orderFor = async (merchantId: string, status: string) => {
    const shopper = await makeCustomer();
    const [order] = await createOrders([
      {
        customerId: shopper.id, merchantId, status: status as never, addressLabel: "H", addressLine1: "1", addressCity: "G",
        addressState: "A", addressPincode: "781001", paymentMethod: "razorpay", total: 40,
        items: [{ productId: "x", variantId: null, name: "X", price: 40, quantity: 1, merchantId }],
      },
    ]);
    return order.id;
  };
  const move = (token: string, id: string, status: string) => api.call("PATCH", `/merchants/me/orders/${id}/status`, { token, body: { status } });

  it("a shop can't move a finished or unpaid order, or skip steps", async () => {
    const shop = await makeMerchant({ name: "S" });
    for (const [from, to] of [["delivered", "packing"], ["cancelled", "accepted"], ["awaiting_payment", "ready"], ["placed", "ready"]]) {
      const id = await orderFor(shop.id, from);
      assert.equal((await move(shop.token, id, to)).status, 409, `${from} -> ${to}`);
      assert.equal((await Order.findById(id).orFail()).status, from, "unchanged");
    }
  });

  it("an unapproved shop can't accept an order, and another shop can't touch it", async () => {
    const held = await makeMerchant({ name: "Held", profileStatus: PROFILE_STATUS.PENDING_DOCUMENTS });
    const other = await makeMerchant({ name: "Other" });
    const id = await orderFor(held.id, ORDER_STATUS.PLACED);
    assert.equal((await move(held.token, id, "accepted")).status, 403);
    const approved = await makeMerchant({ name: "Mine" });
    await Merchant.updateOne({ _id: held.id }, { $set: { profileStatus: PROFILE_STATUS.APPROVED } });
    assert.equal((await move(other.token, id, "accepted")).status, 404, "not their order");
    assert.equal((await move(approved.token, id, "accepted")).status, 404);
    assert.equal((await Order.findById(id).orFail()).status, "placed");
  });
});
