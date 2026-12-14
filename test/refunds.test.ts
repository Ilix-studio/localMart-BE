/**
 * Refunds and payment reconciliation, against the real app and database. Razorpay (the one outside call) is
 * stubbed, so no network is used and the stub records what we ask of it.
 */
import "./helpers/env";

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, beforeEach, describe, it, mock } from "node:test";

import Driver from "../src/models/Driver";
import Listing from "../src/models/Listing";
import Order from "../src/models/Order";
import Payment from "../src/models/Payment";
import Product from "../src/models/Product";
import Refund from "../src/models/Refund";
import { dispatchWaitingOrders, offerOrder } from "../src/services/dispatch.service";
import { sweepFulfilment } from "../src/services/fulfilment.service";
import { releaseExpiredCheckouts } from "../src/services/checkout.service";
import * as notifications from "../src/services/notification.service";
import { sweepPayments } from "../src/services/paymentReconcile.service";
import * as razorpay from "../src/services/razorpay.service";
import { reconcileRefunds, refundOrder } from "../src/services/refund.service";
import { PROFILE_STATUS } from "../src/types/auth.types";
import { DRIVER_AVAILABILITY } from "../src/types/driver.types";
import { REFUND_REASON } from "../src/types/payment.types";
import { Api, startApp } from "./helpers/app";
import { connect, disconnect, makeAdmin, makeCustomer, makeListing, makeMerchant, makeProduct, resetDatabase } from "./helpers/db";

let api: Api;
let seq = 0;
let refundCalls: { providerPaymentId: string; amountPaise: number; idempotencyKey: string }[];
/** What the refund stub answers; tests change it. */
let refundAnswer: () => Promise<{ id: string; payment_id: string; amount: number; status: string }>;
let alerts: ReturnType<typeof mock.method>;
/** The types of the notifications each audience got. */
let told: { merchant: string[]; customer: string[]; admin: string[] };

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
  refundCalls = [];
  mock.method(razorpay, "createRazorpayOrder", async ({ amountPaise }: { amountPaise: number }) => ({
    id: `order_R${++seq}`,
    amount: amountPaise,
    currency: "INR",
  }));
  refundAnswer = async () => ({ id: `rfnd_R${++seq}`, payment_id: "x", amount: 0, status: "pending" });
  mock.method(razorpay, "createRefund", async (input: { providerPaymentId: string; amountPaise: number; idempotencyKey: string }) => {
    refundCalls.push(input);
    const answer = await refundAnswer();
    return { ...answer, payment_id: input.providerPaymentId, amount: input.amountPaise };
  });
  mock.method(razorpay, "fetchRefund", async (id: string) => ({ id, payment_id: "x", amount: 0, status: "processed" }));
  alerts = mock.method(notifications, "notifyAdmins", async (m: { data: { type: string } }) => void told.admin.push(m.data.type));
  mock.method(notifications, "notifyNewOrder", async () => undefined);
  told = { merchant: [], customer: [], admin: [] };
  mock.method(notifications, "notifyMerchant", async (_id: string, m: { data: { type: string } }) => void told.merchant.push(m.data.type));
  mock.method(notifications, "notifyCustomer", async (_id: string, m: { data: { type: string } }) => void told.customer.push(m.data.type));
  mock.method(notifications, "notifyDriver", async () => undefined);
});

const sign = (secret: string, payload: string) => createHmac("sha256", secret).update(payload).digest("hex");
const webhook = (event: object) => {
  const raw = JSON.stringify(event);
  return api.call("POST", "/payments/razorpay/webhook", { raw, headers: { "X-Razorpay-Signature": sign("razorpay-webhook-test-secret", raw) } });
};
const captured = (orderId: string, paymentId: string) =>
  webhook({ event: "payment.captured", payload: { payment: { entity: { id: paymentId, order_id: orderId } } } });

/** A shopper who checked out ₹50 from one shop, and paid (Razorpay's webhook says captured). */
const paidOrder = async ({ pay = true } = {}) => {
  // The catalogue product is shared; a second order in one test reuses it.
  if (!(await Product.exists({ productId: "ghee" }))) await makeProduct({ productId: "ghee", stockCount: 0 });
  const shop = await makeMerchant({ name: "Ghee Shop" });
  await makeListing(shop.id, "ghee", { price: 50, stockCount: 5 });
  const shopper = await makeCustomer();
  const added = await api.call("POST", "/cart/items", { token: shopper.token, body: { productId: "ghee", sellerId: shop.id } });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const started = await api.call("POST", "/cart/checkout", { token: shopper.token, body: { addressId: shopper.addressId } });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const { id: paymentId, razorpay: rzp } = started.body.data.payment;
  const providerPaymentId = `pay_R${++seq}`;
  if (pay) assert.equal((await captured(rzp.orderId, providerPaymentId)).status, 200);
  const order = await Order.findOne({ paymentId }).orFail();
  // Setting the scene sends its own notices (payment confirmed); let them land and clear them, so each test
  // sees only what it causes.
  await new Promise((r) => setTimeout(r, 60));
  told.merchant.length = told.customer.length = told.admin.length = 0;
  return { shop, shopper, paymentId, providerOrderId: rzp.orderId as string, providerPaymentId, orderId: order._id as string };
};

const reject = (shopToken: string, orderId: string) =>
  api.call("PATCH", `/merchants/me/orders/${orderId}/status`, { token: shopToken, body: { status: "rejected" } });

const stockOfShop = async (merchantId: string) => (await Listing.findOne({ merchantId }).orFail()).stockCount;
const settle = () => new Promise((r) => setTimeout(r, 150));

describe("refunds", () => {
  it("a shop rejecting a paid order starts one refund, and it is processed only when Razorpay says so", async () => {
    const o = await paidOrder();
    assert.equal((await reject(o.shop.token, o.orderId)).status, 200);
    await settle();

    assert.equal(refundCalls.length, 1);
    assert.equal(refundCalls[0].providerPaymentId, o.providerPaymentId);
    assert.equal(refundCalls[0].amountPaise, 5000);
    assert.match(refundCalls[0].idempotencyKey, /^[A-Za-z0-9_-]{10,}$/);

    let refund = await Refund.findOne({ orderId: o.orderId }).orFail();
    assert.equal(refund.status, "processing", "asked, not yet refunded: Razorpay answered pending");
    assert.equal((await Order.findById(o.orderId).orFail()).refundStatus, "pending");
    assert.equal((await Payment.findById(o.paymentId).orFail()).status, "paid", "not marked refunded merely because we asked");

    // Razorpay's webhook says it went through, and says it twice.
    const processed = { event: "refund.processed", payload: { refund: { entity: { id: refund.providerRefundId, payment_id: o.providerPaymentId, amount: 5000, status: "processed", receipt: refund._id } } } };
    assert.equal((await webhook(processed)).status, 200);
    assert.equal((await webhook(processed)).status, 200);

    refund = await Refund.findById(refund._id).orFail();
    assert.equal(refund.status, "processed");
    assert.equal(refund.events.filter((e) => e.type === "processed").length, 1, "the duplicate changed nothing");
    const payment = await Payment.findById(o.paymentId).orFail();
    assert.equal(payment.refundedPaise, 5000, "counted once");
    assert.equal(payment.status, "refunded");
    assert.equal((await Order.findById(o.orderId).orFail()).refundStatus, "processed");
  });

  it("never refunds the same order twice, however it is asked", async () => {
    const o = await paidOrder();
    await Promise.all([refundOrder(o.orderId, REFUND_REASON.MERCHANT_REJECTED), refundOrder(o.orderId, REFUND_REASON.MERCHANT_REJECTED)]);
    await refundOrder(o.orderId, REFUND_REASON.MERCHANT_REJECTED);
    assert.equal(await Refund.countDocuments({ orderId: o.orderId }), 1);
    assert.equal(refundCalls.length, 1);
  });

  it("when Razorpay is down the refund is kept and retried with the same idempotency key", async () => {
    const o = await paidOrder();
    refundAnswer = async () => {
      throw new razorpay.RazorpayApiError("Razorpay answered 503", 503);
    };
    await reject(o.shop.token, o.orderId);
    await settle();

    let refund = await Refund.findOne({ orderId: o.orderId }).orFail();
    assert.equal(refund.status, "failed");
    assert.ok(refund.nextAttemptAt, "a retry is scheduled");
    assert.equal((await Order.findById(o.orderId).orFail()).refundStatus, "pending", "still on its way, not failed for good");

    // Razorpay is back; the retry job runs when it is due.
    refundAnswer = async () => ({ id: "rfnd_Back1", payment_id: "x", amount: 0, status: "processed" });
    await reconcileRefunds(new Date(Date.now() + 10 * 60_000));

    refund = await Refund.findById(refund._id).orFail();
    assert.equal(refund.status, "processed");
    assert.equal(refundCalls.length, 2);
    assert.equal(refundCalls[0].idempotencyKey, refundCalls[1].idempotencyKey, "a retry can't pay out twice");
    assert.equal((await Payment.findById(o.paymentId).orFail()).status, "refunded");
  });

  it("an error that will never succeed is final: admins are told, and an admin retry is a new request", async () => {
    const o = await paidOrder();
    refundAnswer = async () => {
      throw new razorpay.RazorpayApiError("The payment has been fully refunded already.", 400, "BAD_REQUEST_ERROR");
    };
    await reject(o.shop.token, o.orderId);
    await settle();

    const refund = await Refund.findOne({ orderId: o.orderId }).orFail();
    assert.equal(refund.status, "failed");
    assert.equal(refund.nextAttemptAt, null);
    assert.equal((await Order.findById(o.orderId).orFail()).refundStatus, "failed");
    assert.ok(alerts.mock.calls.some((c) => (c.arguments[0] as { data: { type: string } }).data.type === "refund.failed"));
    await reconcileRefunds(new Date(Date.now() + 3600_000));
    assert.equal(refundCalls.length, 1, "no automatic retry of a refused request");

    const admin = await makeAdmin();
    refundAnswer = async () => ({ id: "rfnd_Admin1", payment_id: "x", amount: 0, status: "processed" });
    const retried = await api.call("POST", `/admin/refunds/${refund._id}/retry`, { token: admin.token });
    assert.equal(retried.status, 200);
    assert.equal(retried.body.data.status, "processed");
    assert.notEqual(refundCalls[1].idempotencyKey, refundCalls[0].idempotencyKey);
  });

  it("refuses to refund an unpaid payment, or more than was paid", async () => {
    const unpaid = await paidOrder({ pay: false });
    const admin = await makeAdmin();
    const denied = await api.call("POST", "/admin/refunds", { token: admin.token, body: { paymentId: unpaid.paymentId } });
    assert.equal(denied.status, 409);
    assert.equal(denied.body.code, "REFUND_NOT_ALLOWED");
    assert.equal(refundCalls.length, 0);
    assert.equal(await Refund.countDocuments(), 0);

    const paid = await paidOrder();
    const tooMuch = await api.call("POST", "/admin/refunds", { token: admin.token, body: { paymentId: paid.paymentId, amount: 60 } });
    assert.equal(tooMuch.status, 409);
    const part = await api.call("POST", "/admin/refunds", { token: admin.token, body: { paymentId: paid.paymentId, amount: 30, key: "first-part-refund" } });
    assert.equal(part.status, 201);
    const rest = await api.call("POST", "/admin/refunds", { token: admin.token, body: { paymentId: paid.paymentId, amount: 30, key: "second-part-refund" } });
    assert.equal(rest.status, 409, "30 + 30 is more than the 50 paid");
    assert.equal(refundCalls.length, 1);
  });

  it("a payment that arrives after its checkout lapsed is refunded automatically", async () => {
    const o = await paidOrder({ pay: false });
    assert.equal(await releaseExpiredCheckouts(new Date(Date.now() + 16 * 60_000)), 1);
    assert.equal(await captured(o.providerOrderId, o.providerPaymentId).then((r) => r.status), 200);
    await settle();

    const payment = await Payment.findById(o.paymentId).orFail();
    assert.equal(payment.status, "refund_due");
    assert.equal(refundCalls.length, 1);
    assert.equal(refundCalls[0].amountPaise, 5000);
    assert.equal(refundCalls[0].providerPaymentId, o.providerPaymentId);
    assert.equal(await stockOfShop(o.shop.id), 5, "the stock is not taken twice");
  });

  it("admins can see each refund with its full audit trail", async () => {
    const o = await paidOrder();
    await reject(o.shop.token, o.orderId);
    await settle();
    const admin = await makeAdmin();
    const list = await api.call("GET", "/admin/refunds", { token: admin.token });
    assert.equal(list.status, 200);
    assert.equal(list.body.data.length, 1);
    const types = list.body.data[0].events.map((e: { type: string }) => e.type);
    assert.deepEqual(types.slice(0, 3), ["created", "attempt", "submitted"]);
    const customerSees = await api.call("GET", "/admin/refunds", { token: o.shopper.token });
    assert.equal(customerSees.status, 403);
  });

  it("ignores a refund webhook it did not cause", async () => {
    const res = await webhook({ event: "refund.processed", payload: { refund: { entity: { id: "rfnd_Foreign", payment_id: "pay_X", amount: 100, status: "processed" } } } });
    assert.equal(res.status, 200);
    assert.equal(await Refund.countDocuments(), 0);
  });
});

describe("payment reconciliation", () => {
  const capturedAtRazorpay = (providerPaymentId: string) =>
    mock.method(razorpay, "fetchOrderPayments", async () => [{ id: providerPaymentId, status: "captured", amount: 5000 }]);

  it("a payment captured but never confirmed by the app is confirmed by the sweep", async () => {
    const o = await paidOrder({ pay: false });
    capturedAtRazorpay("pay_Missed1");
    const result = await sweepPayments(new Date(Date.now() + 3 * 60_000));
    assert.equal(result.confirmed, 1);
    const payment = await Payment.findById(o.paymentId).orFail();
    assert.equal(payment.status, "paid");
    assert.equal((await Order.findById(o.orderId).orFail()).status, "placed");
  });

  it("never releases a checkout that Razorpay captured, even past its hold", async () => {
    const o = await paidOrder({ pay: false });
    capturedAtRazorpay("pay_Missed2");
    const result = await sweepPayments(new Date(Date.now() + 16 * 60_000));
    assert.equal(result.released, 0);
    assert.equal((await Payment.findById(o.paymentId).orFail()).status, "paid");
    assert.equal((await Order.findById(o.orderId).orFail()).status, "placed");
    assert.equal(await stockOfShop(o.shop.id), 4, "the stock stays taken: the order stands");
  });

  it("keeps the hold when Razorpay can't be asked, and releases when it confirms nothing was paid", async () => {
    const o = await paidOrder({ pay: false });
    mock.method(razorpay, "fetchOrderPayments", async () => {
      throw new razorpay.RazorpayApiError("Could not reach Razorpay", 0);
    });
    assert.equal((await sweepPayments(new Date(Date.now() + 16 * 60_000))).released, 0);
    assert.equal((await Payment.findById(o.paymentId).orFail()).status, "created");

    mock.restoreAll();
    mock.method(razorpay, "fetchOrderPayments", async () => [{ id: "pay_F", status: "failed", amount: 5000 }]);
    assert.equal((await sweepPayments(new Date(Date.now() + 16 * 60_000))).released, 1);
    assert.equal((await Payment.findById(o.paymentId).orFail()).status, "expired");
    assert.equal(await stockOfShop(o.shop.id), 5);
  });

  it("a duplicate payment webhook places the order once", async () => {
    const o = await paidOrder();
    const again = await captured(o.providerOrderId, o.providerPaymentId);
    assert.equal(again.status, 200);
    assert.equal(await Order.countDocuments({ paymentId: o.paymentId, status: "placed" }), 1);
    assert.equal(await stockOfShop(o.shop.id), 4, "taken once");
  });

  it("a stale Product check keeps unrelated stock untouched", async () => {
    await makeProduct({ productId: "other", stockCount: 7 });
    const o = await paidOrder();
    await reject(o.shop.token, o.orderId);
    assert.equal((await Product.findOne({ productId: "other" }).orFail()).stockCount, 7);
  });
});

describe("merchant deadlines", () => {
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

  it("a shop that doesn't accept in time is chased once, everyone is told, and the order stays", async () => {
    const o = await paidOrder();
    await Order.updateOne({ _id: o.orderId }, { $set: { placedAt: minutesAgo(3) } });

    assert.equal((await sweepFulfilment()).acceptanceExpired, 1);
    const order = await Order.findById(o.orderId).orFail();
    assert.equal(order.status, "placed", "not cancelled yet");
    assert.ok(order.acceptanceExpiredAt);
    assert.deepEqual(told.merchant, ["order.acceptance_expired"]);
    assert.deepEqual(told.customer, ["order.acceptance_expired"]);
    assert.ok(told.admin.includes("order.acceptance_expired"));

    assert.equal((await sweepFulfilment()).acceptanceExpired, 0, "no repeat alerts");
    assert.equal(told.merchant.length, 1);
  });

  it("after the longer limit the order is ended and the customer is refunded", async () => {
    const o = await paidOrder();
    await Order.updateOne({ _id: o.orderId }, { $set: { placedAt: minutesAgo(11) } });
    assert.equal((await sweepFulfilment()).cancelled, 1);
    await settle();

    const order = await Order.findById(o.orderId).orFail();
    assert.equal(order.status, "rejected");
    assert.equal(order.cancelReason, "merchant_timeout");
    assert.equal(refundCalls.length, 1);
    assert.equal(refundCalls[0].amountPaise, 5000);
    assert.equal((await Refund.findOne({ orderId: o.orderId }).orFail()).reason, "merchant_timeout");
    assert.equal((await sweepFulfilment()).cancelled, 0);
    assert.equal(refundCalls.length, 1);
  });

  it("a shop that accepts in time is left alone", async () => {
    const o = await paidOrder();
    const accepted = await api.call("PATCH", `/merchants/me/orders/${o.orderId}/status`, { token: o.shop.token, body: { status: "accepted" } });
    assert.equal(accepted.status, 200);
    await Order.updateOne({ _id: o.orderId }, { $set: { placedAt: minutesAgo(30) } });
    assert.deepEqual(await sweepFulfilment(), { acceptanceExpired: 0, cancelled: 0, delayed: 0 });
    assert.equal((await Order.findById(o.orderId).orFail()).status, "accepted");
  });

  it("a slow packer is escalated and the customer told, but a paid order is never silently cancelled", async () => {
    const o = await paidOrder();
    await api.call("PATCH", `/merchants/me/orders/${o.orderId}/status`, { token: o.shop.token, body: { status: "accepted" } });
    await api.call("PATCH", `/merchants/me/orders/${o.orderId}/status`, { token: o.shop.token, body: { status: "packing" } });
    await settle(); // the accepted / packing notices the two moves sent
    told.merchant.length = told.customer.length = told.admin.length = 0;
    await Order.updateOne({ _id: o.orderId }, { $set: { acceptedAt: minutesAgo(31) } });

    assert.equal((await sweepFulfilment()).delayed, 1);
    assert.equal((await Order.findById(o.orderId).orFail()).status, "packing");
    assert.deepEqual(told.merchant, ["order.prep_delayed"]);
    assert.deepEqual(told.customer, ["order.prep_delayed"]);
    assert.equal((await sweepFulfilment()).delayed, 0, "told once");
    assert.equal(refundCalls.length, 0);
  });
});

describe("ready orders without a driver", () => {
  const onlineDriver = async () => {
    const d = await Driver.create({
      name: "Driver",
      email: `d-${seq++}@test.local`,
      profileStatus: PROFILE_STATUS.APPROVED,
      isAvailable: true,
      availabilityStatus: DRIVER_AVAILABILITY.ONLINE,
      lastHeartbeatAt: new Date(),
    });
    return d._id as string;
  };
  const readyOrder = async () => {
    const o = await paidOrder();
    await Order.updateOne({ _id: o.orderId }, { $set: { status: "ready", readyAt: new Date() } });
    return o;
  };

  it("waits, tells the shop, customer and admins once, and hands the order to a driver who comes online", async () => {
    const o = await readyOrder();
    assert.equal(await offerOrder(o.orderId), null);

    let order = await Order.findById(o.orderId).orFail();
    assert.ok(order.waitingForDriverSince, "WAITING_FOR_DRIVER");
    assert.equal(order.driverId, null);
    assert.deepEqual(told.merchant, ["order.waiting_for_driver"]);
    assert.deepEqual(told.customer, ["order.waiting_for_driver"]);
    assert.ok(told.admin.includes("order.waiting_for_driver"));

    // Retrying while nobody is free doesn't repeat the alerts.
    await dispatchWaitingOrders(new Date(), true);
    await dispatchWaitingOrders(new Date(), true);
    assert.equal(told.merchant.length, 1);
    assert.equal(told.customer.length, 1);

    const driver = await onlineDriver();
    assert.equal(await dispatchWaitingOrders(new Date(), true), 1);
    order = await Order.findById(o.orderId).orFail();
    assert.equal(order.offeredDriverId, driver);
    assert.equal(order.waitingForDriverSince, null);
  });

  it("two orders and one free driver: the driver is offered exactly one", async () => {
    const a = await readyOrder();
    const b = await readyOrder();
    const driver = await onlineDriver();
    await Promise.all([offerOrder(a.orderId), offerOrder(b.orderId)]);
    const offered = await Order.countDocuments({ offeredDriverId: driver });
    assert.equal(offered, 1);
    assert.equal((await Driver.findById(driver).orFail()).availabilityStatus, "offered");
  });
});
