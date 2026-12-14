import "./helpers/env";

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, beforeEach, describe, it, mock } from "node:test";

import CartItem from "../src/models/CartItem";
import Listing from "../src/models/Listing";
import Merchant from "../src/models/Merchant";
import Order from "../src/models/Order";
import Payment from "../src/models/Payment";
import Product from "../src/models/Product";
import { releaseExpiredCheckouts } from "../src/services/checkout.service";
import * as notifications from "../src/services/notification.service";
import * as razorpay from "../src/services/razorpay.service";
import { Api, startApp } from "./helpers/app";
import {
  connect,
  disconnect,
  makeCustomer,
  makeListing,
  makeMerchant,
  makeProduct,
  resetDatabase,
} from "./helpers/db";

let api: Api;
let orderSeq = 0;

before(async () => {
  await connect();
  api = await startApp();
});

after(async () => {
  await api.close();
  await disconnect();
});

beforeEach(async () => {
  mock.restoreAll();
  await resetDatabase();
  // Razorpay is the one outside call; everything else runs for real.
  mock.method(razorpay, "createRazorpayOrder", async ({ amountPaise }: { amountPaise: number }) => ({
    id: `order_Test${++orderSeq}`,
    amount: amountPaise,
    currency: "INR",
  }));
  // A late payment is refunded automatically; Razorpay answers "pending" until the bank finishes.
  mock.method(razorpay, "createRefund", async ({ providerPaymentId, amountPaise }: { providerPaymentId: string; amountPaise: number }) => ({
    id: `rfnd_Test${++orderSeq}`,
    payment_id: providerPaymentId,
    amount: amountPaise,
    status: "pending",
  }));
});

const sign = (secret: string, payload: string) =>
  createHmac("sha256", secret).update(payload).digest("hex");

const stockOf = async (productId: string) =>
  (await Product.findOne({ productId }).orFail()).stockCount;

const shopStockOf = async (merchantId: string) =>
  (await Listing.findOne({ merchantId }).orFail()).stockCount;

describe("cart", () => {
  it("refuses what can't be bought", async () => {
    const shopper = await makeCustomer();
    await makeProduct({ productId: "ghee", stockCount: 1 });
    await makeProduct({ productId: "rx", category: "medicine", requiresPrescription: true, stockCount: 5 });
    await makeProduct({
      productId: "tomato",
      variants: [{ variantId: "500g", label: "500 g", price: 20, stockCount: 3 }],
    });

    const tooMany = await api.call("POST", "/cart/items", {
      token: shopper.token,
      body: { productId: "ghee", quantity: 2 },
    });
    assert.equal(tooMany.status, 409);
    assert.equal(tooMany.body.code, "OUT_OF_STOCK");

    const prescription = await api.call("POST", "/cart/items", {
      token: shopper.token,
      body: { productId: "rx" },
    });
    assert.equal(prescription.status, 403);

    const noSize = await api.call("POST", "/cart/items", {
      token: shopper.token,
      body: { productId: "tomato" },
    });
    assert.equal(noSize.status, 400);
  });

  it("a customer can't touch another customer's cart line", async () => {
    const owner = await makeCustomer();
    const other = await makeCustomer();
    await makeProduct({ productId: "ghee", stockCount: 5 });

    const added = await api.call("POST", "/cart/items", { token: owner.token, body: { productId: "ghee" } });
    const lineId = added.body.data.items[0].id;

    const r = await api.call("PATCH", `/cart/items/${lineId}`, {
      token: other.token,
      body: { quantity: 3 },
    });
    assert.equal(r.status, 404);
    const line = await CartItem.findById(lineId).orFail();
    assert.equal(line.quantity, 1);
  });

  it("a shopper can change, remove and clear their own lines", async () => {
    const shopper = await makeCustomer();
    await makeProduct({ productId: "ghee", price: 50, stockCount: 4 });
    await makeProduct({
      productId: "tomato",
      variants: [{ variantId: "500g", label: "500 g", price: 20, stockCount: 3 }],
    });
    await api.call("POST", "/cart/items", { token: shopper.token, body: { productId: "ghee" } });
    const added = await api.call("POST", "/cart/items", {
      token: shopper.token,
      body: { productId: "tomato", variantId: "500g" },
    });
    const [ghee, tomato] = added.body.data.items;

    const changed = await api.call("PATCH", `/cart/items/${ghee.id}`, {
      token: shopper.token,
      body: { quantity: 3 },
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.data.items[0].quantity, 3);
    assert.equal(changed.body.data.subtotal, 170);

    const tooMany = await api.call("PATCH", `/cart/items/${ghee.id}`, {
      token: shopper.token,
      body: { quantity: 5 },
    });
    assert.equal(tooMany.status, 409);
    assert.equal(tooMany.body.code, "OUT_OF_STOCK");

    const removed = await api.call("DELETE", `/cart/items/${tomato.id}`, { token: shopper.token });
    assert.deepEqual(removed.body.data.items.map((i: { productId: string }) => i.productId), ["ghee"]);
    const again = await api.call("DELETE", `/cart/items/${tomato.id}`, { token: shopper.token });
    assert.equal(again.status, 404);

    const cleared = await api.call("DELETE", "/cart", { token: shopper.token });
    assert.equal(cleared.body.data.items.length, 0);
    assert.equal(await CartItem.countDocuments(), 0);
  });
});

describe("checkout and payment", () => {
  const fillCart = async (token: string, productId = "ghee") => {
    const r = await api.call("POST", "/cart/items", { token, body: { productId } });
    assert.equal(r.status, 200);
  };

  it("two shoppers racing for the last unit: one wins, stock never goes negative", async () => {
    await makeProduct({ productId: "ghee", stockCount: 1 });
    const first = await makeCustomer();
    const second = await makeCustomer();
    await fillCart(first.token);
    await fillCart(second.token);

    const replies = await Promise.all(
      [first, second].map((c) =>
        api.call("POST", "/cart/checkout", { token: c.token, body: { addressId: c.addressId } }),
      ),
    );

    assert.deepEqual(replies.map((r) => r.status).sort(), [201, 409]);
    assert.equal(replies.find((r) => r.status === 409)?.body.code, "OUT_OF_STOCK");
    assert.equal(await stockOf("ghee"), 0);
  });

  it("a retried checkout returns the same payment and holds the stock once", async () => {
    await makeProduct({ productId: "ghee", stockCount: 3 });
    const shopper = await makeCustomer();
    await fillCart(shopper.token);
    const request = {
      token: shopper.token,
      body: { addressId: shopper.addressId },
      headers: { "Idempotency-Key": "checkout-key-0001" },
    };

    const firstTry = await api.call("POST", "/cart/checkout", request);
    const retry = await api.call("POST", "/cart/checkout", request);

    assert.equal(firstTry.status, 201);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.data.payment.id, firstTry.body.data.payment.id);
    assert.equal(retry.body.data.payment.status, "created");
    assert.equal(await stockOf("ghee"), 2);
  });

  it("verify accepts only Razorpay's signature, then places the orders", async () => {
    await makeProduct({ productId: "ghee", stockCount: 3 });
    const shopper = await makeCustomer();
    await fillCart(shopper.token);
    const started = await api.call("POST", "/cart/checkout", {
      token: shopper.token,
      body: { addressId: shopper.addressId },
    });
    const { id, razorpay: rzp } = started.body.data.payment;

    const forged = await api.call("POST", `/payments/${id}/verify`, {
      token: shopper.token,
      body: { razorpay_order_id: rzp.orderId, razorpay_payment_id: "pay_Forged1", razorpay_signature: "0".repeat(64) },
    });
    assert.equal(forged.status, 400);
    assert.equal(forged.body.code, "PAYMENT_INVALID");

    const paymentId = "pay_Genuine1";
    const genuine = await api.call("POST", `/payments/${id}/verify`, {
      token: shopper.token,
      body: {
        razorpay_order_id: rzp.orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: sign("razorpay-test-secret", `${rzp.orderId}|${paymentId}`),
      },
    });
    assert.equal(genuine.status, 200);
    assert.equal(genuine.body.data.payment.status, "paid");
    assert.ok(genuine.body.data.orders.every((o: { status: string }) => o.status === "placed"));
    assert.equal((await api.call("GET", "/cart", { token: shopper.token })).body.data.items.length, 0);
  });

  it("the webhook needs a valid signature and places a paid checkout", async () => {
    await makeProduct({ productId: "ghee", stockCount: 3 });
    const shopper = await makeCustomer();
    await fillCart(shopper.token);
    const started = await api.call("POST", "/cart/checkout", {
      token: shopper.token,
      body: { addressId: shopper.addressId },
    });
    const { id, razorpay: rzp } = started.body.data.payment;
    const event = JSON.stringify({
      event: "payment.captured",
      payload: { payment: { entity: { id: "pay_Hook1", order_id: rzp.orderId } } },
    });

    const unsigned = await api.call("POST", "/payments/razorpay/webhook", {
      raw: event,
      headers: { "X-Razorpay-Signature": "f".repeat(64) },
    });
    assert.equal(unsigned.status, 400);

    const signed = await api.call("POST", "/payments/razorpay/webhook", {
      raw: event,
      headers: { "X-Razorpay-Signature": sign("razorpay-webhook-test-secret", event) },
    });
    assert.equal(signed.status, 200);
    const payment = await Payment.findById(id).orFail();
    assert.equal(payment.status, "paid");
  });

  it("a second checkout replaces the first, so the stock is held once", async () => {
    await makeProduct({ productId: "ghee", stockCount: 1 });
    const shopper = await makeCustomer();
    await fillCart(shopper.token);
    const start = () =>
      api.call("POST", "/cart/checkout", { token: shopper.token, body: { addressId: shopper.addressId } });

    const first = await start();
    // The one unit is held by the first checkout, and is still this shopper's to buy.
    const second = await start();

    assert.equal(second.status, 201);
    assert.equal(await stockOf("ghee"), 0);
    const replacedId = first.body.data.payment.id;
    const replaced = await Payment.findById(replacedId).orFail();
    assert.equal(replaced.status, "cancelled");
    const replacedOrders = await Order.find({ paymentId: replacedId });
    assert.ok(replacedOrders.every((o) => o.status === "cancelled"));
  });

  it("a failed attempt keeps the checkout open and says why", async () => {
    await makeProduct({ productId: "ghee", stockCount: 2 });
    const shopper = await makeCustomer();
    await fillCart(shopper.token);
    const started = await api.call("POST", "/cart/checkout", {
      token: shopper.token,
      body: { addressId: shopper.addressId },
    });
    const { id, razorpay: rzp } = started.body.data.payment;
    const event = JSON.stringify({
      event: "payment.failed",
      payload: { payment: { entity: { id: "pay_Declined1", order_id: rzp.orderId, error_description: "Card declined" } } },
    });

    const r = await api.call("POST", "/payments/razorpay/webhook", {
      raw: event,
      headers: { "X-Razorpay-Signature": sign("razorpay-webhook-test-secret", event) },
    });

    assert.equal(r.status, 200);
    const view = await api.call("GET", `/payments/${id}`, { token: shopper.token });
    assert.equal(view.body.data.payment.status, "created");
    assert.equal(view.body.data.payment.failureReason, "Card declined");
    assert.ok(view.body.data.payment.razorpay, "can still be paid");
    assert.equal(await stockOf("ghee"), 1);
  });

  it("an unpaid checkout lapses and returns its stock; paying it late flags a refund", async () => {
    await makeProduct({ productId: "ghee", stockCount: 2 });
    const shopper = await makeCustomer();
    await fillCart(shopper.token);
    const started = await api.call("POST", "/cart/checkout", {
      token: shopper.token,
      body: { addressId: shopper.addressId },
    });
    const { id, razorpay: rzp } = started.body.data.payment;
    assert.equal(await stockOf("ghee"), 1);

    // As the sweeper sees it once the 15-minute hold has passed.
    assert.equal(await releaseExpiredCheckouts(new Date(Date.now() + 16 * 60_000)), 1);
    assert.equal(await stockOf("ghee"), 2);
    assert.equal((await Payment.findById(id).orFail()).status, "expired");

    const alerted = mock.method(
      notifications,
      "notifyAdmins",
      async (_message: notifications.PushMessage, _label: string) => undefined,
    );
    const event = JSON.stringify({
      event: "payment.captured",
      payload: { payment: { entity: { id: "pay_Late1", order_id: rzp.orderId } } },
    });
    const late = await api.call("POST", "/payments/razorpay/webhook", {
      raw: event,
      headers: { "X-Razorpay-Signature": sign("razorpay-webhook-test-secret", event) },
    });

    assert.equal(late.status, 200);
    const payment = await Payment.findById(id).orFail();
    assert.equal(payment.status, "refund_due");
    assert.equal(payment.providerPaymentId, "pay_Late1");
    const lateOrders = await Order.find({ paymentId: id });
    assert.ok(lateOrders.every((o) => o.status === "cancelled"), "never placed");
    assert.equal(await stockOf("ghee"), 2, "stock not taken twice");
    assert.equal(alerted.mock.callCount(), 1);
    assert.equal(alerted.mock.calls[0].arguments[0].data.type, "payment.refund_due");
  });

  it("cancelling an unpaid checkout puts the stock back", async () => {
    await makeProduct({ productId: "ghee", stockCount: 2 });
    const shopper = await makeCustomer();
    await fillCart(shopper.token);
    const started = await api.call("POST", "/cart/checkout", {
      token: shopper.token,
      body: { addressId: shopper.addressId },
    });
    assert.equal(await stockOf("ghee"), 1);

    const cancelled = await api.call("POST", `/payments/${started.body.data.payment.id}/cancel`, {
      token: shopper.token,
    });

    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.data.payment.status, "cancelled");
    assert.equal(await stockOf("ghee"), 2);
  });
});

describe("buying from a shop", () => {
  it("the shopper picks the seller; each seller's stock is held and each gets its own order", async () => {
    await makeProduct({ productId: "ghee", price: 250, stockCount: 2 });
    const shop = await makeMerchant({ name: "Daily Grocer" });
    await makeListing(shop.id, "ghee", { price: 240, stockCount: 1 });
    const shopper = await makeCustomer();
    const add = (body: object) => api.call("POST", "/cart/items", { token: shopper.token, body });

    const unpicked = await add({ productId: "ghee" });
    assert.equal(unpicked.status, 400);
    assert.match(unpicked.body.message, /Pick a shop for ghee: Local Mart, Daily Grocer/);
    assert.deepEqual(unpicked.body.details, [
      { sellerId: null, name: "Local Mart" },
      { sellerId: shop.id, name: "Daily Grocer" },
    ]);

    const fromShop = await add({ productId: "ghee", sellerId: shop.id });
    assert.equal(fromShop.status, 200);
    const tooMany = await add({ productId: "ghee", sellerId: shop.id });
    assert.equal(tooMany.status, 409, "the shop has only one");
    const fromLocalMart = await add({ productId: "ghee", sellerId: null });
    assert.deepEqual(
      fromLocalMart.body.data.items.map((i: { seller: { id: string | null }; unitPrice: number }) => [
        i.seller.id,
        i.unitPrice,
      ]),
      [
        [shop.id, 240],
        [null, 250],
      ],
    );

    const started = await api.call("POST", "/cart/checkout", {
      token: shopper.token,
      body: { addressId: shopper.addressId },
    });
    assert.equal(started.status, 201);
    assert.equal(started.body.data.payment.amount, 490);
    const orders = await Order.find({ paymentId: started.body.data.payment.id });
    assert.deepEqual(orders.map((o) => o.merchantId).sort(), [shop.id, null].sort());
    assert.equal(await shopStockOf(shop.id), 0);
    assert.equal(await stockOf("ghee"), 1);

    await api.call("POST", `/payments/${started.body.data.payment.id}/cancel`, { token: shopper.token });
    assert.equal(await shopStockOf(shop.id), 1, "back on the shop's shelf");
    assert.equal(await stockOf("ghee"), 2, "back on Local Mart's shelf");
  });

  it("with one seller in stock, the shopper needn't pick", async () => {
    await makeProduct({ productId: "ghee", price: 250, stockCount: 0 });
    const shop = await makeMerchant();
    await makeListing(shop.id, "ghee", { price: 240, stockCount: 3 });
    const shopper = await makeCustomer();

    const r = await api.call("POST", "/cart/items", { token: shopper.token, body: { productId: "ghee" } });

    assert.equal(r.status, 200);
    assert.equal(r.body.data.items[0].seller.id, shop.id);
  });

  it("a line from a shop that closes or stops selling can't be checked out", async () => {
    await makeProduct({ productId: "ghee", price: 250 });
    const shop = await makeMerchant({ name: "Daily Grocer" });
    await makeListing(shop.id, "ghee", { price: 240, stockCount: 3 });
    const shopper = await makeCustomer();
    await api.call("POST", "/cart/items", {
      token: shopper.token,
      body: { productId: "ghee", sellerId: shop.id },
    });
    const cartLine = async () =>
      (await api.call("GET", "/cart", { token: shopper.token })).body.data;

    await Merchant.updateOne({ _id: shop.id }, { $set: { isOpen: false } });
    const closed = await cartLine();
    assert.equal(closed.canCheckout, false);
    assert.equal(closed.items[0].problem, "Daily Grocer is not taking orders right now");
    const refused = await api.call("POST", "/cart/checkout", {
      token: shopper.token,
      body: { addressId: shopper.addressId },
    });
    assert.equal(refused.status, 409);
    assert.equal(await shopStockOf(shop.id), 3, "nothing held");

    await Merchant.updateOne({ _id: shop.id }, { $set: { isOpen: true } });
    await Listing.deleteMany({ merchantId: shop.id });
    const unlisted = await cartLine();
    assert.equal(unlisted.items[0].problem, "This shop no longer sells it");
    assert.equal(unlisted.items[0].seller.id, shop.id);
  });
});
