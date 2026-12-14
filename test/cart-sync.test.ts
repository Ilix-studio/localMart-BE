/**
 * The cart is replaced all or nothing: one bad line, a failed write or a concurrent sync never leaves a
 * partial cart.
 */
import "./helpers/env";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";

import Cart from "../src/models/Cart";
import CartItem from "../src/models/CartItem";
import { Api, startApp } from "./helpers/app";
import { connect, disconnect, makeCustomer, makeProduct, resetDatabase } from "./helpers/db";

let api: Api;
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
});

const sync = (token: string, items: object[]) => api.call("PUT", "/cart", { token, body: { items } });
const linesOf = async (customerId: string) => {
  const cart = await Cart.findOne({ customerId });
  return cart ? CartItem.find({ cartId: cart._id }).sort({ productRef: 1 }).lean<any[]>() : [];
};

describe("cart sync", () => {
  it("replaces the cart with the given lines, adding duplicates together", async () => {
    const shopper = await makeCustomer();
    await makeProduct({ productId: "ghee", price: 50, stockCount: 9 });
    await makeProduct({ productId: "rice", price: 20, stockCount: 9 });
    await api.call("POST", "/cart/items", { token: shopper.token, body: { productId: "rice", quantity: 5 } });

    const res = await sync(shopper.token, [
      { productId: "ghee", quantity: 1 },
      { productId: "ghee", quantity: 2 },
    ]);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.items.length, 1, "the old rice line is gone");
    assert.equal(res.body.data.items[0].quantity, 3);
    assert.equal(res.body.data.itemCount, 3);
  });

  it("one bad line changes nothing: the old cart is kept intact", async () => {
    const shopper = await makeCustomer();
    await makeProduct({ productId: "ghee", price: 50, stockCount: 9 });
    await makeProduct({ productId: "rice", price: 20, stockCount: 2 });
    await api.call("POST", "/cart/items", { token: shopper.token, body: { productId: "ghee", quantity: 2 } });

    const unknown = await sync(shopper.token, [{ productId: "ghee", quantity: 1 }, { productId: "no-such-product" }]);
    assert.equal(unknown.status, 404);
    const tooMany = await sync(shopper.token, [{ productId: "ghee", quantity: 1 }, { productId: "rice", quantity: 3 }]);
    assert.equal(tooMany.status, 409);

    const lines = await linesOf(shopper.id);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].quantity, 2, "still the original cart");
  });

  it("a database failure while writing leaves the old cart, never a partial one", async () => {
    const shopper = await makeCustomer();
    await makeProduct({ productId: "ghee", price: 50, stockCount: 9 });
    await makeProduct({ productId: "rice", price: 20, stockCount: 9 });
    await api.call("POST", "/cart/items", { token: shopper.token, body: { productId: "ghee", quantity: 2 } });

    const original = CartItem.insertMany.bind(CartItem);
    mock.method(CartItem, "insertMany", async (docs: any, options: any) => {
      await original([docs[0]], options); // the first line lands...
      throw new Error("disk full"); // ...then the write fails
    });
    const res = await sync(shopper.token, [{ productId: "rice", quantity: 1 }, { productId: "ghee", quantity: 5 }]);
    assert.equal(res.status, 500);
    mock.restoreAll();

    const lines = await linesOf(shopper.id);
    assert.equal(lines.length, 1, "the transaction rolled back, including the line that had landed");
    assert.equal(lines[0].quantity, 2);
  });

  it("concurrent syncs end with exactly one of the carts, never a mix", async () => {
    const shopper = await makeCustomer();
    await makeProduct({ productId: "ghee", price: 50, stockCount: 20 });
    await makeProduct({ productId: "rice", price: 20, stockCount: 20 });
    const a = [{ productId: "ghee", quantity: 3 }];
    const b = [{ productId: "rice", quantity: 4 }, { productId: "ghee", quantity: 1 }];
    await Promise.all([sync(shopper.token, a), sync(shopper.token, b), sync(shopper.token, a), sync(shopper.token, b)]);

    const lines = (await linesOf(shopper.id)).map((l) => `${l.quantity}`).sort().join(",");
    assert.ok(lines === "3" || lines === "1,4", `a whole cart, not a mix: ${lines}`);
  });

  it("an empty list empties the cart, and another customer's cart is untouched", async () => {
    const shopper = await makeCustomer();
    const other = await makeCustomer();
    await makeProduct({ productId: "ghee", price: 50, stockCount: 9 });
    await api.call("POST", "/cart/items", { token: shopper.token, body: { productId: "ghee" } });
    await api.call("POST", "/cart/items", { token: other.token, body: { productId: "ghee" } });
    assert.equal((await sync(shopper.token, [])).body.data.items.length, 0);
    assert.equal((await linesOf(other.id)).length, 1);
  });
});

describe("delivery destination", () => {
  const checkout = (token: string, addressId: string) => api.call("POST", "/cart/checkout", { token, body: { addressId } });

  it("an unpinned address is refused when pinning is required, and accepted once pinned", async () => {
    process.env.REQUIRE_PINNED_ADDRESS = "true";
    try {
      const shopper = await makeCustomer();
      await makeProduct({ productId: "ghee", price: 50, stockCount: 9 });
      await api.call("POST", "/cart/items", { token: shopper.token, body: { productId: "ghee" } });

      const refused = await checkout(shopper.token, shopper.addressId);
      assert.equal(refused.status, 409);
      assert.equal(refused.body.code, "ADDRESS_NOT_PINNED");

      const Address = (await import("../src/models/Address")).default;
      await Address.updateOne({ _id: shopper.addressId }, { $set: { location: { type: "Point", coordinates: [91.74, 26.14] } } });
      mock.method(await import("../src/services/razorpay.service"), "createRazorpayOrder", async ({ amountPaise }: { amountPaise: number }) => ({ id: "order_Pin1", amount: amountPaise, currency: "INR" }));
      assert.equal((await checkout(shopper.token, shopper.addressId)).status, 201);
    } finally {
      delete process.env.REQUIRE_PINNED_ADDRESS;
    }
  });

  it("changing the saved address later never changes an order already placed", async () => {
    const shopper = await makeCustomer();
    await makeProduct({ productId: "ghee", price: 50, stockCount: 9 });
    const Address = (await import("../src/models/Address")).default;
    const Order = (await import("../src/models/Order")).default;
    await Address.updateOne({ _id: shopper.addressId }, { $set: { location: { type: "Point", coordinates: [91.74, 26.14] } } });
    mock.method(await import("../src/services/razorpay.service"), "createRazorpayOrder", async ({ amountPaise }: { amountPaise: number }) => ({ id: "order_Snap1", amount: amountPaise, currency: "INR" }));
    await api.call("POST", "/cart/items", { token: shopper.token, body: { productId: "ghee" } });
    assert.equal((await checkout(shopper.token, shopper.addressId)).status, 201);

    await Address.updateOne({ _id: shopper.addressId }, { $set: { line1: "Somewhere else", location: { type: "Point", coordinates: [77.2, 28.6] } } });
    const order = await Order.findOne({ customerId: shopper.id }).orFail();
    assert.equal(order.addressLine1, "1 Test Road");
    assert.deepEqual(order.addressLocation?.coordinates, [91.74, 26.14]);
  });
});
