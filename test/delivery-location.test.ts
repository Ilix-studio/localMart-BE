/**
 * Where shops and doors are, and what drivers are told about the trip between
 * them. Cloudinary and the photo hours are stubbed; the rest runs for real.
 */
import "./helpers/env";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it, mock } from "node:test";

import * as cloudinaryConfig from "../src/config/cloudinaryConfig";
import * as helperUpload from "../src/config/helperUpload";
import Driver from "../src/models/Driver";
import Merchant from "../src/models/Merchant";
import Order from "../src/models/Order";
import { createOrders } from "../src/services/order.service";
import * as razorpay from "../src/services/razorpay.service";
import * as shopService from "../src/services/shop.service";
import { PROFILE_STATUS, ROLES } from "../src/types/auth.types";
import type { LatLng } from "../src/types/geo.types";
import { ORDER_STATUS } from "../src/types/order.types";
import { toGeoPoint } from "../src/utils/geo";
import { generateToken } from "../src/utils/jwt";
import { Api, startApp } from "./helpers/app";
import {
  connect,
  disconnect,
  makeCustomer,
  makeMerchant,
  makeProduct,
  resetDatabase,
} from "./helpers/db";

let api: Api;

before(async () => {
  await connect();
  api = await startApp();
});

after(async () => {
  await api.close();
  await disconnect();
});

let uploads = 0;

beforeEach(async () => {
  mock.restoreAll();
  await resetDatabase();
  uploads = 0;
  mock.method(shopService, "isShopPhotoTime", () => true);
  mock.method(cloudinaryConfig, "cloudinaryConfigured", () => true);
  mock.method(helperUpload, "uploadImageBuffer", async () => {
    uploads += 1;
    return { url: `https://img.test/shop-${uploads}.jpg`, publicId: `shop-${uploads}` };
  });
  mock.method(helperUpload, "deleteImage", async () => undefined);
});

// Guwahati: a shop in Ulubari, another out in Khanapara, a door in Dispur, a driver in Paltan Bazaar.
const ulubari = { lat: 26.1766, lng: 91.753 };
const khanapara = { lat: 26.121, lng: 91.818 };
const dispur = { lat: 26.1433, lng: 91.7898 };
const paltanBazaar = { lat: 26.184, lng: 91.75 };

const shopPhoto = (fields: Record<string, string>, withPhoto = true) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  if (withPhoto) form.append("photo", new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" }), "shop.jpg");
  return form;
};

const at = ({ lat, lng }: LatLng, accuracy = 8) => ({ lat: String(lat), lng: String(lng), accuracy: String(accuracy) });

describe("shop photo and location", () => {
  it("is refused outside 10 am to 5 pm, before the photo is read", async () => {
    mock.method(shopService, "isShopPhotoTime", () => false);
    const shop = await makeMerchant();
    const r = await api.call("POST", "/merchants/me/shop/photo", { token: shop.token, form: shopPhoto(at(ulubari)) });
    assert.equal(r.status, 409);
    assert.match(r.body.message, /between 10 am and 5 pm/);
    assert.equal(uploads, 0);
  });

  it("needs a photo and a precise, real fix in India", async () => {
    const shop = await makeMerchant();
    const send = (form: FormData) => api.call("POST", "/merchants/me/shop/photo", { token: shop.token, form });

    assert.match((await send(shopPhoto(at(ulubari), false))).body.message, /Attach the shop photo/);
    assert.match((await send(shopPhoto(at(ulubari, 80)))).body.message, /only accurate to 80 m/);
    assert.match((await send(shopPhoto({ ...at(ulubari), mocked: "true" }))).body.message, /mock location/);
    assert.match((await send(shopPhoto(at({ lat: 51.5, lng: -0.12 })))).body.message, /outside India/);
    const r = await send(shopPhoto({ lat: "26.1", lng: "91.7" }));
    assert.equal(r.status, 400);
    assert.equal(uploads, 0, "nothing refused is uploaded");
  });

  it("is for approved merchants only", async () => {
    const held = await makeMerchant({ profileStatus: PROFILE_STATUS.UNDER_REVIEW });
    const r = await api.call("POST", "/merchants/me/shop/photo", { token: held.token, form: shopPhoto(at(ulubari)) });
    assert.equal(r.status, 403);
  });

  it("answers 503 when photo storage isn't set up", async () => {
    mock.method(cloudinaryConfig, "cloudinaryConfigured", () => false);
    const shop = await makeMerchant();
    const r = await api.call("POST", "/merchants/me/shop/photo", { token: shop.token, form: shopPhoto(at(ulubari)) });
    assert.equal(r.status, 503);
  });

  it("saves the photo and the fix as the shop's location; a new photo replaces the old", async () => {
    const shop = await makeMerchant();
    const first = await api.call("POST", "/merchants/me/shop/photo", { token: shop.token, form: shopPhoto(at(ulubari, 12)) });
    assert.equal(first.status, 200);
    assert.equal(first.body.data.photoUrl, "https://img.test/shop-1.jpg");
    assert.deepEqual(first.body.data.location, { ...ulubari, accuracyM: 12 });
    assert.ok(first.body.data.photoTakenAt);

    const read = await api.call("GET", "/merchants/me/shop", { token: shop.token });
    assert.deepEqual(read.body.data.location, { ...ulubari, accuracyM: 12 });
    assert.equal(read.body.data.photoUrl, "https://img.test/shop-1.jpg");

    const moved = { lat: 26.1771, lng: 91.7535 };
    const second = await api.call("POST", "/merchants/me/shop/photo", { token: shop.token, form: shopPhoto(at(moved, 6)) });
    assert.equal(second.status, 200);
    assert.deepEqual(second.body.data.location, { ...moved, accuracyM: 6 });
    const deleted = (helperUpload.deleteImage as unknown as { mock: { calls: { arguments: unknown[] }[] } }).mock.calls;
    assert.deepEqual(deleted.map((c) => c.arguments[0]), ["shop-1"]);
  });
});

describe("address pins", () => {
  it("an address can be saved pinned or not, and pinned later, by its owner only", async () => {
    const shopper = await makeCustomer();
    const other = await makeCustomer();
    const address = { label: "Home", line1: "12 GS Road", city: "Guwahati", state: "Assam", pincode: "781006" };

    const pinned = await api.call("POST", "/customers/me/addresses", { token: shopper.token, body: { ...address, ...at(dispur, 20) } });
    assert.equal(pinned.status, 201);
    assert.deepEqual(pinned.body.data.location, { ...dispur, accuracyM: 20 });

    const plain = await api.call("POST", "/customers/me/addresses", { token: shopper.token, body: address });
    assert.equal(plain.status, 201);
    assert.equal(plain.body.data.location, undefined);

    const vague = await api.call("POST", "/customers/me/addresses", { token: shopper.token, body: { ...address, ...at(dispur, 150) } });
    assert.equal(vague.status, 400, "indoors gets 100 m of slack, not more");

    const pin = (token: string, id: string) =>
      api.call("PATCH", `/customers/me/addresses/${id}/location`, { token, body: at(dispur, 30) });
    assert.equal((await pin(other.token, plain.body.data.id)).status, 404, "not someone else's address");
    const later = await pin(shopper.token, plain.body.data.id);
    assert.equal(later.status, 200);
    assert.deepEqual(later.body.data.location, { ...dispur, accuracyM: 30 });

    const list = await api.call("GET", "/customers/me/addresses", { token: shopper.token });
    assert.deepEqual(
      list.body.data.map((a: { location?: unknown }) => a.location),
      [undefined, { ...dispur, accuracyM: 20 }, { ...dispur, accuracyM: 30 }],
      "makeCustomer's own address first, never pinned",
    );
  });

  it("a checkout carries the pinned door onto its orders", async () => {
    mock.method(razorpay, "createRazorpayOrder", async ({ amountPaise }: { amountPaise: number }) => ({
      id: `order_${randomUUID().slice(0, 8)}`,
      amount: amountPaise,
      currency: "INR",
    }));
    await makeProduct({ productId: "onion", price: 40, stockCount: 5 });
    const shopper = await makeCustomer();
    await api.call("PATCH", `/customers/me/addresses/${shopper.addressId}/location`, { token: shopper.token, body: at(dispur) });
    await api.call("POST", "/cart/items", { token: shopper.token, body: { productId: "onion" } });

    const started = await api.call("POST", "/cart/checkout", { token: shopper.token, body: { addressId: shopper.addressId } });
    assert.equal(started.status, 201);
    const [order] = await Order.find({ paymentId: started.body.data.payment.id }).lean();
    assert.deepEqual(order.addressLocation, toGeoPoint(dispur));
  });
});

describe("driver trips", () => {
  const makeDriver = async () => {
    const driver = await Driver.create({
      name: "Test Driver",
      email: `driver-${randomUUID().slice(0, 8)}@test.local`,
      profileStatus: PROFILE_STATUS.APPROVED,
      isAvailable: true,
    });
    return { id: driver._id, token: generateToken({ id: driver._id, role: ROLES.DRIVER }) };
  };

  const pinnedShop = async (name: string, where: LatLng) => {
    const shop = await makeMerchant({ name });
    await Merchant.updateOne(
      { _id: shop.id },
      { $set: { shopName: name, location: toGeoPoint(where), shopPhotoUrl: `https://img.test/${name}.jpg` } },
    );
    return shop;
  };

  const readyOrder = async (merchantId: string, customerId: string, door: LatLng | null) => {
    const [order] = await createOrders([
      {
        customerId,
        merchantId,
        status: ORDER_STATUS.READY,
        addressLabel: "Home",
        addressLine1: "12 GS Road",
        addressCity: "Guwahati",
        addressState: "Assam",
        addressPincode: "781006",
        addressLocation: door ? toGeoPoint(door) : null,
        paymentMethod: "gpay",
        total: 80,
        driverPayout: 45,
        items: [{ productId: "onion", variantId: null, name: "Onion", price: 40, quantity: 2, merchantId }],
      },
    ]);
    return order.id;
  };

  it("start at the driver, quickest first; the door and the way there only for the driver carrying it", async () => {
    const shopper = await makeCustomer();
    const near = await pinnedShop("Ulubari Fresh", ulubari);
    const far = await pinnedShop("Khanapara Mart", khanapara);
    const farOrder = await readyOrder(far.id, shopper.id, dispur);
    const nearOrder = await readyOrder(near.id, shopper.id, dispur);
    const unpinnedShop = await makeMerchant({ name: "No Photo Yet" });
    const unpinnedOrder = await readyOrder(unpinnedShop.id, shopper.id, dispur);
    const driver = await makeDriver();

    const list = await api.call("GET", `/drivers/me/deliveries?lat=${paltanBazaar.lat}&lng=${paltanBazaar.lng}`, { token: driver.token });
    assert.equal(list.status, 200);
    const deliveries = list.body.data.deliveries;
    assert.deepEqual(
      deliveries.map((d: { id: string }) => d.id),
      [nearOrder, farOrder, unpinnedOrder],
      "Paltan Bazaar is next to Ulubari; a shop without a location goes last",
    );

    const [first] = deliveries;
    assert.deepEqual(first.pickup, ulubari);
    assert.equal(first.shopPhotoUrl, "https://img.test/Ulubari Fresh.jpg");
    assert.ok(first.trip.toShop.km > 0 && first.trip.toShop.minutes > 0);
    assert.ok(first.trip.toCustomer.km > first.trip.toShop.km, "the shop is near the driver, the door further");
    assert.ok(first.trip.etaMinutes > first.trip.toShop.minutes + first.trip.toCustomer.minutes);
    assert.equal(first.dropoff, undefined, "not this driver's delivery yet");
    assert.match(first.navigation.toShop, /destination=26\.1766%2C91\.753/);
    assert.equal(first.navigation.toCustomer, undefined);
    assert.equal(deliveries[2].trip, undefined);

    const accepted = await api.call("POST", `/drivers/me/deliveries/${nearOrder}/advance`, { token: driver.token });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.data.stage, "accepted");
    assert.deepEqual(accepted.body.data.dropoff, dispur);
    assert.match(accepted.body.data.navigation.toCustomer, /destination=26\.1433%2C91\.7898/);
    assert.equal(accepted.body.data.trip.toShop, undefined, "no position sent with the tap: the trip starts at the shop");

    const pickedUp = await api.call("POST", `/drivers/me/deliveries/${nearOrder}/advance`, { token: driver.token });
    assert.equal(pickedUp.body.data.stage, "picked_up");
    assert.equal(pickedUp.body.data.navigation.toShop, undefined, "already collected");
    assert.ok(pickedUp.body.data.navigation.toCustomer);
  });

  it("without the driver's position, trips start at the shop and the list stays newest first", async () => {
    const shopper = await makeCustomer();
    const near = await pinnedShop("Ulubari Fresh", ulubari);
    const far = await pinnedShop("Khanapara Mart", khanapara);
    await readyOrder(near.id, shopper.id, dispur);
    const farOrder = await readyOrder(far.id, shopper.id, dispur);
    const driver = await makeDriver();

    const list = await api.call("GET", "/drivers/me/deliveries", { token: driver.token });
    assert.equal(list.body.data.deliveries[0].id, farOrder);
    assert.equal(list.body.data.deliveries[0].trip.toShop, undefined);
    assert.ok(list.body.data.deliveries[0].trip.toCustomer.km > 0);
  });

  it("a door that was never pinned gives no trip", async () => {
    const shopper = await makeCustomer();
    const shop = await pinnedShop("Ulubari Fresh", ulubari);
    await readyOrder(shop.id, shopper.id, null);
    const driver = await makeDriver();

    const list = await api.call("GET", `/drivers/me/deliveries?lat=${paltanBazaar.lat}&lng=${paltanBazaar.lng}`, { token: driver.token });
    const [delivery] = list.body.data.deliveries;
    assert.equal(delivery.trip, undefined);
    assert.deepEqual(delivery.pickup, ulubari, "the driver can still find the shop");
  });
});
