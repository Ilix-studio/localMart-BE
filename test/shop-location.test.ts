/**
 * Where shops and doors are: the ways a shop can register its location, and what routing does with it.
 */
import "./helpers/env";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import Merchant from "../src/models/Merchant";
import { PROFILE_STATUS } from "../src/types/auth.types";
import { Api, startApp } from "./helpers/app";
import { connect, disconnect, makeAdmin, makeCustomer, makeListing, makeMerchant, makeProduct, resetDatabase } from "./helpers/db";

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

const gps = { lat: 26.1445, lng: 91.7362 };
const put = (token: string, body: object) => api.call("PUT", "/merchants/me/shop/location", { token, body });

describe("shop location registration", () => {
  it("a shop can save its location from GPS or a map pin without the photo, marked unverified", async () => {
    const shop = await makeMerchant({ name: "S" });
    const fromGps = await put(shop.token, { source: "gps", ...gps, accuracy: 30, mocked: false });
    assert.equal(fromGps.status, 200);
    let row = await Merchant.findById(shop.id).orFail();
    assert.equal(row.locationSource, "gps");
    assert.equal(row.locationVerified, false);
    assert.equal(row.shopPhotoUrl, null, "no photo was needed");
    assert.equal(row.profileStatus, PROFILE_STATUS.APPROVED, "approval is separate");

    const fromMap = await put(shop.token, { source: "map", lat: 26.15, lng: 91.74 });
    assert.equal(fromMap.status, 200);
    row = await Merchant.findById(shop.id).orFail();
    assert.equal(row.locationSource, "map");
    assert.equal(row.locationAccuracyM, null);
  });

  it("refuses an imprecise or mock GPS fix, an unknown source, and points outside India", async () => {
    const shop = await makeMerchant({ name: "S" });
    assert.equal((await put(shop.token, { source: "gps", ...gps, accuracy: 400 })).status, 400);
    assert.equal((await put(shop.token, { source: "gps", ...gps, accuracy: 20, mocked: true })).status, 400);
    assert.equal((await put(shop.token, { source: "teleport", ...gps })).status, 400);
    assert.equal((await put(shop.token, { source: "map", lat: 51.5, lng: -0.12 })).status, 400);
    assert.equal((await put(shop.token, { source: "map", lat: 99, lng: 91 })).status, 400);
    assert.equal((await Merchant.findById(shop.id).orFail()).location, null);
  });

  it("an unapproved shop can't register a location, and an administrator can enter one by hand, verified", async () => {
    const held = await makeMerchant({ name: "H", profileStatus: PROFILE_STATUS.PENDING_DOCUMENTS });
    assert.equal((await put(held.token, { source: "map", ...gps })).status, 403);

    const admin = await makeAdmin();
    const set = await api.call("PUT", `/admin/merchants/${held.id}/location`, { token: admin.token, body: gps });
    assert.equal(set.status, 200);
    const row = await Merchant.findById(held.id).orFail();
    assert.equal(row.locationSource, "admin");
    assert.equal(row.locationVerified, true);
    assert.equal(row.profileStatus, PROFILE_STATUS.PENDING_DOCUMENTS, "still held: location is not approval");

    const outside = await api.call("PUT", `/admin/merchants/${held.id}/location`, { token: admin.token, body: { lat: 0, lng: 0 } });
    assert.equal(outside.status, 400);
    const shopper = await makeCustomer();
    assert.equal((await api.call("PUT", `/admin/merchants/${held.id}/location`, { token: shopper.token, body: gps })).status, 403);
  });

  it("routing picks the nearest shop with a location, never a shop with none, and can require verified ones", async () => {
    const shopper = await makeCustomer();
    const Address = (await import("../src/models/Address")).default;
    await Address.updateOne({ _id: shopper.addressId }, { $set: { location: { type: "Point", coordinates: [91.74, 26.14] } } });
    await makeProduct({ productId: "ghee", stockCount: 0 });
    const nearShop = await makeMerchant({ name: "Near" });
    const farShop = await makeMerchant({ name: "Far" });
    const nowhere = await makeMerchant({ name: "Nowhere" });
    for (const s of [nearShop, farShop, nowhere]) await makeListing(s.id, "ghee", { price: 50, stockCount: 5 });
    await put(nearShop.token, { source: "map", lat: 26.141, lng: 91.741 }); // unverified, close
    await put(farShop.token, { source: "map", lat: 26.3, lng: 91.9 }); // unverified, far
    await Merchant.updateOne({ _id: farShop.id }, { $set: { locationVerified: true } });

    const add = () => api.call("POST", "/cart/items", { token: shopper.token, body: { productId: "ghee", addressId: shopper.addressId } });
    assert.equal((await add()).body.data.items[0].seller.id, nearShop.id, "nearest, though unverified");

    await api.call("DELETE", "/cart", { token: shopper.token });
    process.env.ROUTING_REQUIRES_VERIFIED_LOCATION = "true";
    try {
      assert.equal((await add()).body.data.items[0].seller.id, farShop.id, "only the verified shop is considered");
    } finally {
      delete process.env.ROUTING_REQUIRES_VERIFIED_LOCATION;
    }
  });
});
