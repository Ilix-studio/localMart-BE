import "./helpers/env";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";

import Listing from "../src/models/Listing";
import Product from "../src/models/Product";
import * as catalogService from "../src/services/catalog.service";
import * as notifications from "../src/services/notification.service";
import { MAX_SYNC_ROWS } from "../src/validators/catalog.validator";
import { Api, startApp } from "./helpers/app";
import {
  connect,
  disconnect,
  makeAdmin,
  makeCustomer,
  makeListing,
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

beforeEach(async () => {
  mock.restoreAll();
  await resetDatabase();
});

const newProduct = {
  productId: "smoke-ghee",
  name: "Ghee",
  image: "/ghee.png",
  category: "grocery",
  subCategory: "oil-ghee",
  price: 249.5,
  stockCount: 0,
};

const stockOf = async (productId: string) =>
  (await Product.findOne({ productId }).orFail()).stockCount;

describe("GET /api/products (public)", () => {
  it("lists active products a page at a time, with the catalog mode", async () => {
    await makeProduct({ productId: "c-rice", name: "Rice" });
    await makeProduct({ productId: "a-atta", name: "Atta" });
    await makeProduct({ productId: "b-dal", name: "Dal" });
    await makeProduct({ productId: "z-old", name: "Old", isActive: false });

    const r = await api.call("GET", "/products?limit=2");

    assert.equal(r.status, 200);
    assert.equal(r.body.success, true);
    assert.equal(r.body.count, 2);
    assert.deepEqual(
      r.body.data.map((p: { id: string }) => p.id),
      ["a-atta", "b-dal"],
    );
    assert.deepEqual(r.body.meta, {
      mode: "preview",
      showStock: false,
      page: 1,
      limit: 2,
      total: 3,
      totalPages: 2,
    });
  });

  it("in live mode lists only what can be bought", async () => {
    await makeProduct({ productId: "in-stock", stockCount: 5 });
    await makeProduct({ productId: "sold-out", stockCount: 0 });
    await makeProduct({
      productId: "sized",
      variants: [
        { variantId: "500g", label: "500 g", price: 20, stockCount: 0 },
        { variantId: "1kg", label: "1 kg", price: 38, stockCount: 2 },
      ],
    });

    const r = await api.call("GET", "/products");

    assert.equal(r.status, 200);
    assert.equal(r.body.meta.mode, "live");
    assert.deepEqual(
      r.body.data.map((p: { id: string }) => p.id).sort(),
      ["in-stock", "sized"],
    );
  });

  it("in live mode lists sold-out products too when asked, still only active ones", async () => {
    await makeProduct({ productId: "in-stock", stockCount: 5 });
    await makeProduct({ productId: "sold-out", stockCount: 0 });
    await makeProduct({ productId: "retired", stockCount: 0, isActive: false });

    const r = await api.call("GET", "/products?includeSoldOut=true");

    assert.equal(r.status, 200);
    assert.equal(r.body.meta.mode, "live");
    assert.deepEqual(
      r.body.data.map((p: { id: string }) => p.id).sort(),
      ["in-stock", "sold-out"],
    );
  });

  it("rejects bad query parameters, naming the field", async () => {
    for (const query of ["category=bogus", "limit=101", "page=0", "limit=abc"]) {
      const r = await api.call("GET", `/products?${query}`);
      assert.equal(r.status, 400, query);
      assert.equal(r.body.code, "VALIDATION_FAILED", query);
      assert.match(r.body.details[0].path, /^query\./, query);
    }
  });

  it("allows the largest page and returns an empty page past the end", async () => {
    await makeProduct({ productId: "only-one" });

    const largest = await api.call("GET", "/products?limit=100");
    assert.equal(largest.status, 200);
    assert.equal(largest.body.meta.limit, 100);

    const past = await api.call("GET", "/products?page=5");
    assert.equal(past.status, 200);
    assert.deepEqual(past.body.data, []);
    assert.equal(past.body.meta.total, 1);
  });

  it("selects one product with its sizes", async () => {
    await makeProduct({
      productId: "tomato",
      variants: [{ variantId: "500g", label: "500 g", price: 20, stockCount: 3 }],
    });

    const r = await api.call("GET", "/products/tomato");

    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data.variants, [
      { id: "500g", label: "500 g", price: 20, stockCount: 3 },
    ]);
  });

  it("answers 404 for a retired or unknown product and 400 for a malformed id", async () => {
    await makeProduct({ productId: "retired", isActive: false });

    for (const id of ["retired", "never-existed"]) {
      const r = await api.call("GET", `/products/${id}`);
      assert.equal(r.status, 404, id);
      assert.equal(r.body.code, "NOT_FOUND", id);
    }

    const malformed = await api.call("GET", `/products/${encodeURIComponent("bad id!")}`);
    assert.equal(malformed.status, 400);
    assert.equal(malformed.body.details[0].path, "params.productId");
  });
});

describe("GET /api/products/admin/catalog", () => {
  it("lists out-of-stock products even in live mode, for an admin only", async () => {
    await makeProduct({ productId: "in-stock", stockCount: 5 });
    await makeProduct({ productId: "sold-out", stockCount: 0 });
    await makeProduct({ productId: "medicine", stockCount: 0, category: "medicine" });
    await makeProduct({ productId: "retired", stockCount: 0, isActive: false });
    const admin = await makeAdmin();
    const merchant = await makeMerchant();

    const all = await api.call("GET", "/products/admin/catalog", { token: admin.token });
    assert.equal(all.status, 200);
    assert.deepEqual(
      all.body.data.map((p: { id: string }) => p.id).sort(),
      ["in-stock", "medicine", "sold-out"],
    );
    assert.equal(all.body.meta.total, 3);

    const grocery = await api.call("GET", "/products/admin/catalog?category=grocery", { token: admin.token });
    assert.deepEqual(grocery.body.data.map((p: { id: string }) => p.id).sort(), ["in-stock", "sold-out"]);

    assert.equal((await api.call("GET", "/products/admin/catalog")).status, 401);
    assert.equal((await api.call("GET", "/products/admin/catalog", { token: merchant.token })).status, 403);
  });
});

describe("admin product writes", () => {
  it("require a signed-in admin", async () => {
    const customer = await makeCustomer();
    const merchant = await makeMerchant();

    const anonymous = await api.call("POST", "/products", { body: newProduct });
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.code, "UNAUTHENTICATED");

    for (const token of [customer.token, merchant.token]) {
      const r = await api.call("POST", "/products", { token, body: newProduct });
      assert.equal(r.status, 403);
      assert.equal(r.body.code, "FORBIDDEN");
    }
    assert.equal(await Product.countDocuments(), 0);
  });

  it("create validates the payload and ignores fields a caller may not set", async () => {
    const admin = await makeAdmin();
    const merchant = await makeMerchant();

    const missingName = await api.call("POST", "/products", {
      token: admin.token,
      body: { ...newProduct, name: undefined },
    });
    assert.equal(missingName.status, 400);
    assert.match(missingName.body.message, /^body\.name: /);

    const fractionalPaise = await api.call("POST", "/products", {
      token: admin.token,
      body: { ...newProduct, price: 1.234 },
    });
    assert.equal(fractionalPaise.status, 400);

    const priceAndSizes = await api.call("POST", "/products", {
      token: admin.token,
      body: { ...newProduct, variants: [{ id: "1l", label: "1 L", price: 500 }] },
    });
    assert.equal(priceAndSizes.status, 400);
    assert.match(priceAndSizes.body.message, /either variants or a fixed price/);

    const created = await api.call("POST", "/products", {
      token: admin.token,
      body: { ...newProduct, merchantId: merchant.id, isAdmin: true, id: "hijack" },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.message, "Product created");
    assert.equal(created.body.data.id, "smoke-ghee");
    assert.equal(created.body.data.price, 249.5);
    const row = await Product.findOne({ productId: "smoke-ghee" }).orFail();
    assert.equal(row.merchantId, null, "merchantId in the body is not an owner");
  });

  it("create refuses a duplicate id", async () => {
    const admin = await makeAdmin();
    await makeProduct({ productId: "smoke-ghee" });

    const r = await api.call("POST", "/products", { token: admin.token, body: newProduct });

    assert.equal(r.status, 409);
    assert.equal(r.body.code, "ALREADY_EXISTS");
  });

  it("create gives each product its own generated id when none is sent", async () => {
    const admin = await makeAdmin();
    const { productId: _chosen, ...fish } = { ...newProduct, name: "Fish", category: "livestock-vegetables", subCategory: "fish" };

    const first = await api.call("POST", "/products", { token: admin.token, body: fish });
    const second = await api.call("POST", "/products", { token: admin.token, body: fish });

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.match(first.body.data.id, /^[a-z0-9]{12}$/);
    assert.notEqual(first.body.data.id, second.body.data.id, "same name, different products");
    assert.equal((await api.call("GET", `/products/${first.body.data.id}`)).body.data.name, "Fish");
  });

  it("update changes fields and checks the product as it will stand", async () => {
    const admin = await makeAdmin();
    await makeProduct({ productId: "smoke-ghee", price: 249.5 });

    const price = await api.call("PATCH", "/products/smoke-ghee", {
      token: admin.token,
      body: { price: 260 },
    });
    assert.equal(price.status, 200);
    assert.equal(price.body.data.price, 260);

    const nothing = await api.call("PATCH", "/products/smoke-ghee", {
      token: admin.token,
      body: { productId: "renamed" },
    });
    assert.equal(nothing.status, 400, "unknown keys are stripped, leaving nothing to change");

    const rxGrocery = await api.call("PATCH", "/products/smoke-ghee", {
      token: admin.token,
      body: { requiresPrescription: true },
    });
    assert.equal(rxGrocery.status, 400);

    const toSizes = await api.call("PATCH", "/products/smoke-ghee", {
      token: admin.token,
      body: { price: null, variants: [{ id: "500ml", label: "500 ml", price: 140, stockCount: 4 }] },
    });
    assert.equal(toSizes.status, 200);
    assert.equal(toSizes.body.data.variants[0].id, "500ml");

    const missing = await api.call("PATCH", "/products/nope", {
      token: admin.token,
      body: { price: 1 },
    });
    assert.equal(missing.status, 404);
  });

  it("delete retires a product, and an update can restore it", async () => {
    const admin = await makeAdmin();
    await makeProduct({ productId: "smoke-ghee" });

    const retired = await api.call("DELETE", "/products/smoke-ghee", { token: admin.token });
    assert.equal(retired.status, 200);
    assert.deepEqual(retired.body.data, { id: "smoke-ghee", isActive: false });
    assert.equal((await api.call("GET", "/products/smoke-ghee")).status, 404);

    const restored = await api.call("PATCH", "/products/smoke-ghee", {
      token: admin.token,
      body: { isActive: true },
    });
    assert.equal(restored.status, 200);
    assert.equal((await api.call("GET", "/products/smoke-ghee")).status, 200);
  });
});

describe("merchant listings", () => {
  const tomato = () =>
    makeProduct({
      productId: "tomato",
      category: "livestock-vegetables",
      variants: [
        { variantId: "500g", label: "500 g", price: 20, stockCount: 0 },
        { variantId: "1kg", label: "1 kg", price: 38, stockCount: 0 },
      ],
    });

  it("a shop sells a catalogue product at its own price, and shoppers see every seller", async () => {
    const veg = await makeMerchant({ name: "Veg Corner", businessTypes: ["vegetable-vendor"] });
    const grocer = await makeMerchant({ name: "Daily Grocer" });
    await tomato();
    await makeProduct({ productId: "ghee", price: 250, stockCount: 2 });

    const listed = await api.call("POST", "/products/merchant/stock/tomato", {
      token: veg.token,
      body: { variants: [{ id: "500g", price: 18, stockCount: 5 }] },
    });
    assert.equal(listed.status, 201);
    assert.deepEqual(listed.body.data.variants, [{ id: "500g", label: "500 g", price: 18, stockCount: 5 }]);
    assert.deepEqual(listed.body.data.unpricedSizes, [{ id: "1kg", label: "1 kg" }]);
    assert.equal(listed.body.data.approvalStatus, "approved");

    const ghee = await api.call("POST", "/products/merchant/stock/ghee", {
      token: grocer.token,
      body: { price: 240, stockCount: 3 },
    });
    assert.equal(ghee.status, 201);

    // Local Mart has no tomatoes, so the shop is the only seller shown.
    const tomatoPage = await api.call("GET", "/products/tomato");
    assert.deepEqual(
      tomatoPage.body.data.sellers.map((s: { sellerId: string | null; name: string }) => [s.sellerId, s.name]),
      [[veg.id, "Veg Corner"]],
    );
    assert.deepEqual(tomatoPage.body.data.variants, [
      { id: "500g", label: "500 g", price: 18, stockCount: 5 },
      { id: "1kg", label: "1 kg", price: 38, stockCount: 0 },
    ]);

    // Both sell ghee: the card shows the lowest price and all the stock.
    const gheePage = await api.call("GET", "/products/ghee");
    assert.equal(gheePage.body.data.price, 240);
    assert.equal(gheePage.body.data.stockCount, 5);
    assert.deepEqual(
      gheePage.body.data.sellers.map((s: { sellerId: string | null; price: number; stockCount: number }) => [
        s.sellerId,
        s.price,
        s.stockCount,
      ]),
      [
        [null, 250, 2],
        [grocer.id, 240, 3],
      ],
    );

    const list = await api.call("GET", "/products");
    assert.equal(list.body.meta.mode, "live");
    assert.deepEqual(list.body.data.map((p: { id: string }) => p.id), ["ghee", "tomato"]);
  });

  it("a shop browses only its aisles and sees what it already sells", async () => {
    const veg = await makeMerchant({ businessTypes: ["vegetable-vendor"] });
    await tomato();
    await makeProduct({ productId: "ghee" });
    await makeListing(veg.id, "tomato", { variants: [{ variantId: "500g", price: 18, stockCount: 1 }] });

    const r = await api.call("GET", "/products/merchant/catalog", { token: veg.token });

    assert.equal(r.status, 200);
    assert.deepEqual(
      r.body.data.map((p: { id: string; listed: boolean }) => [p.id, p.listed]),
      [["tomato", true]],
    );
  });

  it("refuses a second listing, another aisle, the wrong shape, or a product not on sale", async () => {
    const grocer = await makeMerchant();
    const chemist = await makeMerchant({ businessTypes: ["pharmacy"] });
    await tomato();
    await makeProduct({ productId: "ghee", price: 250 });
    await makeProduct({ productId: "retired", isActive: false });
    const select = (token: string, productId: string, body: unknown) =>
      api.call("POST", `/products/merchant/stock/${productId}`, { token, body });

    assert.equal((await select(grocer.token, "ghee", { price: 240 })).status, 201);
    const twice = await select(grocer.token, "ghee", { price: 230 });
    assert.equal(twice.status, 409);

    const otherAisle = await select(chemist.token, "ghee", { price: 240 });
    assert.equal(otherAisle.status, 403);

    const general = await makeMerchant({ businessTypes: ["general-store"] });
    const priceForSizes = await select(general.token, "tomato", { price: 20 });
    assert.equal(priceForSizes.status, 400);
    assert.match(priceForSizes.body.message, /sold in sizes/);
    const unknownSize = await select(general.token, "tomato", { variants: [{ id: "2kg", price: 70 }] });
    assert.equal(unknownSize.status, 400);
    assert.match(unknownSize.body.message, /"2kg" is not a size/);
    const sizesForPack = await select(general.token, "ghee", { variants: [{ id: "1l", price: 500 }] });
    assert.equal(sizesForPack.status, 400);
    const bothShapes = await select(general.token, "ghee", { price: 1, variants: [{ id: "1l", price: 2 }] });
    assert.equal(bothShapes.status, 400);

    for (const productId of ["retired", "never-existed"]) {
      assert.equal((await select(general.token, productId, { price: 1 })).status, 404, productId);
    }
  });

  it("a shop changes only its own listing", async () => {
    const shopA = await makeMerchant({ name: "Shop A" });
    const shopB = await makeMerchant({ name: "Shop B" });
    await makeProduct({ productId: "ghee", price: 250 });
    await makeListing(shopA.id, "ghee", { price: 240, stockCount: 1 });
    await makeListing(shopB.id, "ghee", { price: 245, stockCount: 1 });

    const changed = await api.call("PATCH", "/products/merchant/stock/ghee", {
      token: shopA.token,
      body: { price: 230, isActive: false },
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.data.price, 230);
    assert.equal(changed.body.data.isActive, false);

    const stepped = await api.call("POST", "/products/merchant/stock/ghee/adjust", {
      token: shopA.token,
      body: { delta: 4 },
    });
    assert.equal(stepped.body.data.stockCount, 5);
    const floored = await api.call("POST", "/products/merchant/stock/ghee/adjust", {
      token: shopA.token,
      body: { delta: -9 },
    });
    assert.equal(floored.body.data.stockCount, 0, "floors at zero");

    const otherShop = await Listing.findOne({ merchantId: shopB.id }).orFail();
    assert.equal(Number(otherShop.price), 245);
    assert.equal(otherShop.stockCount, 1);
    assert.equal(otherShop.isActive, true);

    // The merchant app reads its stock in the product shape it always has.
    const mine = await api.call("GET", "/products/merchant/stock", { token: shopA.token });
    assert.deepEqual(
      mine.body.data.map((l: { id: string; price: number; stockCount: number; isActive: boolean }) => [
        l.id,
        l.price,
        l.stockCount,
        l.isActive,
      ]),
      [["ghee", 230, 0, false]],
    );

    const removed = await api.call("DELETE", "/products/merchant/stock/ghee", { token: shopA.token });
    assert.equal(removed.status, 200);
    const gone = await api.call("PATCH", "/products/merchant/stock/ghee", {
      token: shopA.token,
      body: { price: 1 },
    });
    assert.equal(gone.status, 404);
    assert.equal(await Listing.countDocuments({ merchantId: shopB.id }), 1);
  });

  it("an admin dropping a size drops it from every shop's listing", async () => {
    const admin = await makeAdmin();
    const veg = await makeMerchant({ businessTypes: ["vegetable-vendor"] });
    await tomato();
    await makeListing(veg.id, "tomato", {
      variants: [
        { variantId: "500g", price: 18, stockCount: 2 },
        { variantId: "1kg", price: 35, stockCount: 2 },
      ],
    });

    const r = await api.call("PATCH", "/products/tomato", {
      token: admin.token,
      body: { variants: [{ id: "500g", label: "500 g", price: 20 }] },
    });

    assert.equal(r.status, 200);
    const listing = await Listing.findOne({ merchantId: veg.id }).orFail();
    assert.deepEqual(listing.variants.map((s) => s.variantId), ["500g"]);
  });

  it("a merchant on document hold can't sell", async () => {
    const held = await makeMerchant({ profileStatus: "pending-documents" });
    await makeProduct({ productId: "ghee" });

    const r = await api.call("POST", "/products/merchant/stock/ghee", {
      token: held.token,
      body: { price: 240 },
    });

    assert.equal(r.status, 403);
    assert.equal(r.body.code, "PROFILE_ON_HOLD");
  });
});

describe("merchant proposals", () => {
  const silenceAlerts = () => ({
    admins: mock.method(
      notifications,
      "notifyAdmins",
      async (_message: notifications.PushMessage, _label: string) => undefined,
    ),
    merchant: mock.method(
      notifications,
      "notifyMerchant",
      async (_id: string, _message: notifications.PushMessage, _label: string) => undefined,
    ),
  });

  it("a proposal stays hidden until an admin approves it, then any shop may sell it", async () => {
    const alerts = silenceAlerts();
    const admin = await makeAdmin();
    const grocer = await makeMerchant({ name: "Daily Grocer" });
    const rival = await makeMerchant({ name: "Rival Store" });
    const shopper = await makeCustomer();

    const proposed = await api.call("POST", "/products/merchant/proposals", {
      token: grocer.token,
      body: { ...newProduct, stockCount: 7 },
    });
    assert.equal(proposed.status, 201);
    assert.equal(proposed.body.data.approvalStatus, "pending");
    assert.equal(alerts.admins.mock.callCount(), 1);
    assert.equal(await stockOf("smoke-ghee"), 0, "Local Mart holds none of it");

    // Hidden from shoppers and other shops while in review.
    assert.equal((await api.call("GET", "/products/smoke-ghee")).status, 404);
    assert.equal((await api.call("GET", "/products")).body.data.length, 0);
    const early = await api.call("POST", "/products/merchant/stock/smoke-ghee", {
      token: rival.token,
      body: { price: 200 },
    });
    assert.equal(early.status, 404);
    const cart = await api.call("POST", "/cart/items", {
      token: shopper.token,
      body: { productId: "smoke-ghee" },
    });
    assert.equal(cart.status, 404);

    const mine = await api.call("GET", "/products/merchant/stock", { token: grocer.token });
    assert.deepEqual(
      mine.body.data.map((l: { id: string; stockCount: number; approvalStatus: string }) => [
        l.id,
        l.stockCount,
        l.approvalStatus,
      ]),
      [["smoke-ghee", 7, "pending"]],
    );

    const queue = await api.call("GET", "/products/admin/proposals?status=pending", { token: admin.token });
    assert.equal(queue.status, 200);
    assert.deepEqual(queue.body.data[0].proposedBy, { id: grocer.id, name: "Daily Grocer" });
    assert.equal(queue.body.meta.total, 1);

    const approved = await api.call("PATCH", "/products/smoke-ghee/approval", {
      token: admin.token,
      body: { status: "approved" },
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.data.approvalStatus, "approved");
    assert.equal(alerts.merchant.mock.callCount(), 1);
    assert.equal(alerts.merchant.mock.calls[0].arguments[0], grocer.id);

    const page = await api.call("GET", "/products/smoke-ghee");
    assert.deepEqual(
      page.body.data.sellers.map((s: { sellerId: string | null; price: number; stockCount: number }) => [
        s.sellerId,
        s.price,
        s.stockCount,
      ]),
      [[grocer.id, 249.5, 7]],
    );
    const late = await api.call("POST", "/products/merchant/stock/smoke-ghee", {
      token: rival.token,
      body: { price: 240 },
    });
    assert.equal(late.status, 201);
  });

  it("a rejection says why; the merchant fixes and resubmits it, or withdraws it", async () => {
    silenceAlerts();
    const admin = await makeAdmin();
    const grocer = await makeMerchant();
    const other = await makeMerchant();
    await api.call("POST", "/products/merchant/proposals", { token: grocer.token, body: newProduct });

    const noReason = await api.call("PATCH", "/products/smoke-ghee/approval", {
      token: admin.token,
      body: { status: "rejected" },
    });
    assert.equal(noReason.status, 400);
    assert.equal(noReason.body.details[0].path, "body.note");

    const rejected = await api.call("PATCH", "/products/smoke-ghee/approval", {
      token: admin.token,
      body: { status: "rejected", note: "Photo is blurry" },
    });
    assert.equal(rejected.body.data.approvalStatus, "rejected");
    assert.equal(rejected.body.data.reviewNote, "Photo is blurry");

    const notTheirs = await api.call("PATCH", "/products/merchant/proposals/smoke-ghee", {
      token: other.token,
      body: { image: "/sharp.png" },
    });
    assert.equal(notTheirs.status, 404);

    const resubmitted = await api.call("PATCH", "/products/merchant/proposals/smoke-ghee", {
      token: grocer.token,
      body: { image: "/sharp.png" },
    });
    assert.equal(resubmitted.status, 200);
    assert.equal(resubmitted.body.data.approvalStatus, "pending");
    assert.equal(resubmitted.body.data.reviewNote, undefined);

    await api.call("PATCH", "/products/smoke-ghee/approval", {
      token: admin.token,
      body: { status: "approved" },
    });
    const afterApproval = await api.call("PATCH", "/products/merchant/proposals/smoke-ghee", {
      token: grocer.token,
      body: { name: "Better Ghee" },
    });
    assert.equal(afterApproval.status, 409);
    const withdrawApproved = await api.call("DELETE", "/products/merchant/proposals/smoke-ghee", {
      token: grocer.token,
    });
    assert.equal(withdrawApproved.status, 409);

    await api.call("POST", "/products/merchant/proposals", {
      token: grocer.token,
      body: { ...newProduct, productId: "second-ghee" },
    });
    const withdrawn = await api.call("DELETE", "/products/merchant/proposals/second-ghee", {
      token: grocer.token,
    });
    assert.equal(withdrawn.status, 200);
    assert.equal(await Product.countDocuments({ productId: "second-ghee" }), 0);
  });

  it("a proposal sent without an id gets a generated one", async () => {
    silenceAlerts();
    const grocer = await makeMerchant();
    const { productId: _chosen, ...ghee } = newProduct;

    const r = await api.call("POST", "/products/merchant/proposals", { token: grocer.token, body: ghee });

    assert.equal(r.status, 201);
    assert.match(r.body.data.id, /^[a-z0-9]{12}$/);
  });

  it("a merchant proposes only in its aisles, under a free id", async () => {
    silenceAlerts();
    const chemist = await makeMerchant({ businessTypes: ["pharmacy"] });
    await makeProduct({ productId: "smoke-ghee" });

    const otherAisle = await api.call("POST", "/products/merchant/proposals", {
      token: chemist.token,
      body: { ...newProduct, productId: "new-ghee" },
    });
    assert.equal(otherAisle.status, 403);

    const taken = await api.call("POST", "/products/merchant/proposals", {
      token: chemist.token,
      body: { ...newProduct, category: "medicine", subCategory: "pain" },
    });
    assert.equal(taken.status, 409);
  });
});

describe("stock sync", () => {
  const wmsKey = { "X-Service-Key": "wms-test-key-0123456789abcdef0123456789" };

  const seedStock = async () => {
    await makeProduct({ productId: "ghee", stockCount: 0 });
    await makeProduct({
      productId: "tomato",
      variants: [{ variantId: "500g", label: "500 g", price: 20, stockCount: 0 }],
    });
  };

  it("an admin sync sets absolute counts, and a retry lands on the same numbers", async () => {
    const admin = await makeAdmin();
    await seedStock();
    const items = [
      { productId: "ghee", stockCount: 7 },
      { productId: "tomato", variantId: "500g", stockCount: 3 },
    ];

    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await api.call("POST", "/catalog/stock/sync", {
        token: admin.token,
        body: { items },
      });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.data, { updated: 2, mode: "live" });
    }
    assert.equal(await stockOf("ghee"), 7);
    const sized = await Product.findOne({ "variants.variantId": "500g" }).orFail();
    assert.equal(sized.variants.find((v) => v.variantId === "500g")?.stockCount, 3);
  });

  it("one bad row rejects the whole batch", async () => {
    const admin = await makeAdmin();
    await seedStock();

    const r = await api.call("POST", "/catalog/stock/sync", {
      token: admin.token,
      body: { items: [{ productId: "ghee", stockCount: 9 }, { productId: "ghost", stockCount: 1 }] },
    });

    assert.equal(r.status, 404);
    assert.match(r.body.message, /^items\[1\]/);
    assert.equal(await stockOf("ghee"), 0);
  });

  it("refuses ambiguous, mismatched or malformed rows", async () => {
    const admin = await makeAdmin();
    await seedStock();
    const cases: [string, unknown[], RegExp][] = [
      ["duplicate row", [{ productId: "ghee", stockCount: 1 }, { productId: "ghee", stockCount: 2 }], /^body\.items\.1: /],
      ["size on a fixed pack", [{ productId: "ghee", variantId: "1l", stockCount: 1 }], /not sold in sizes/],
      ["sized without a size", [{ productId: "tomato", stockCount: 1 }], /sold in sizes/],
      ["negative count", [{ productId: "ghee", stockCount: -1 }], /^body\.items\.0\.stockCount/],
      ["fractional count", [{ productId: "ghee", stockCount: 2.5 }], /^body\.items\.0\.stockCount/],
      ["empty batch", [], /^body\.items/],
      [
        "too many rows",
        Array.from({ length: MAX_SYNC_ROWS + 1 }, (_, i) => ({ productId: `p${i}`, stockCount: 1 })),
        /^body\.items/,
      ],
    ];

    for (const [label, items, message] of cases) {
      const r = await api.call("POST", "/catalog/stock/sync", { token: admin.token, body: { items } });
      assert.equal(r.status, 400, label);
      assert.match(r.body.message, message, label);
    }
    assert.equal(await stockOf("ghee"), 0);
  });

  it("the warehouse needs its own key, never an admin token", async () => {
    const admin = await makeAdmin();
    await seedStock();
    const body = { items: [{ productId: "ghee", stockCount: 4 }] };

    const cases: [string, Record<string, string>, string | undefined][] = [
      ["no key", {}, undefined],
      ["wrong key", { "X-Service-Key": "x".repeat(40) }, undefined],
      ["admin token instead", {}, admin.token],
    ];
    for (const [label, headers, token] of cases) {
      const r = await api.call("POST", "/catalog/wms/stock", { headers, token, body });
      assert.equal(r.status, 401, label);
    }
    assert.equal(await stockOf("ghee"), 0);

    const ok = await api.call("POST", "/catalog/wms/stock", { headers: wmsKey, body });
    assert.equal(ok.status, 200);
    assert.equal(await stockOf("ghee"), 4);
  });

  it("accepts either key while one is being rotated, and closes when none is usable", async () => {
    await seedStock();
    const body = { items: [{ productId: "ghee", stockCount: 1 }] };
    const original = process.env.WMS_SYNC_KEY;
    const next = "wms-next-key-abcdef0123456789abcdef01234";

    try {
      process.env.WMS_SYNC_KEY = `${original},${next}`;
      for (const key of [original, next]) {
        const r = await api.call("POST", "/catalog/wms/stock", {
          headers: { "X-Service-Key": String(key) },
          body,
        });
        assert.equal(r.status, 200);
      }

      for (const configured of ["", "too-short"]) {
        process.env.WMS_SYNC_KEY = configured;
        const r = await api.call("POST", "/catalog/wms/stock", {
          headers: { "X-Service-Key": configured || "anything" },
          body,
        });
        assert.equal(r.status, 503, JSON.stringify(configured));
        assert.equal(r.body.code, "UNAVAILABLE");
      }
    } finally {
      process.env.WMS_SYNC_KEY = original;
    }
  });

  it("a warehouse sync tells the admins what changed; a manual sync does not", async () => {
    const admin = await makeAdmin();
    await seedStock();
    const pushed = mock.method(
      notifications,
      "notifyAdmins",
      async (_message: notifications.PushMessage, _label: string) => undefined,
    );

    await api.call("POST", "/catalog/wms/stock", {
      headers: wmsKey,
      body: { items: [{ productId: "ghee", stockCount: 0 }, { productId: "tomato", variantId: "500g", stockCount: 4 }] },
    });
    assert.equal(pushed.mock.callCount(), 1);
    const [message] = pushed.mock.calls[0].arguments;
    assert.match(message.body, /Warehouse updated 2 items · 1 sold out: ghee · 1 running low/);
    assert.equal(message.data.type, "catalog.stock_synced");

    await api.call("POST", "/catalog/stock/sync", {
      token: admin.token,
      body: { items: [{ productId: "ghee", stockCount: 2 }] },
    });
    assert.equal(pushed.mock.callCount(), 1);
  });

  it("concurrent syncs over the same rows neither deadlock nor mix their batches", async () => {
    const admin = await makeAdmin();
    const ids = ["p1", "p2", "p3", "p4", "p5"];
    for (const productId of ids) await makeProduct({ productId });

    const forward = ids.map((productId) => ({ productId, stockCount: 1 }));
    const backward = [...ids].reverse().map((productId) => ({ productId, stockCount: 2 }));
    const replies = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        api.call("POST", "/catalog/stock/sync", {
          token: admin.token,
          body: { items: i % 2 ? backward : forward },
        }),
      ),
    );

    assert.deepEqual(replies.map((r) => r.status), [200, 200, 200, 200, 200, 200]);
    const counts = new Set(
      (await Product.find({}, { stockCount: 1 })).map((p) => p.stockCount),
    );
    assert.equal(counts.size, 1, `rows from different batches: ${[...counts]}`);
  });
});

describe("error replies", () => {
  it("an unexpected failure is a generic 500 that carries the request id and no internals", async () => {
    mock.method(catalogService, "listProducts", async () => {
      throw new Error("connect ECONNREFUSED db.internal:5432 password=hunter2");
    });
    const environment = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";

    try {
      const r = await api.call("GET", "/products", { headers: { "X-Request-Id": "req-test-0001" } });

      assert.equal(r.status, 500);
      assert.equal(r.body.code, "INTERNAL");
      assert.equal(r.body.message, "Something went wrong");
      assert.equal(r.body.stack, null);
      assert.equal(r.body.requestId, "req-test-0001");
      assert.equal(r.headers.get("x-request-id"), "req-test-0001");
      assert.doesNotMatch(JSON.stringify(r.body), /hunter2|ECONNREFUSED/);
    } finally {
      process.env.NODE_ENV = environment;
    }
  });

  it("a database outage is a 503, not a client error", async () => {
    mock.method(catalogService, "listProducts", async () => {
      throw Object.assign(new Error("Server selection timed out after 10000 ms"), {
        name: "MongooseServerSelectionError",
      });
    });

    const r = await api.call("GET", "/products");

    assert.equal(r.status, 503);
    assert.equal(r.body.code, "UNAVAILABLE");
  });

  it("a malformed request id is replaced with a fresh one", async () => {
    const r = await api.call("GET", "/products", { headers: { "X-Request-Id": "has spaces\tand tabs" } });
    assert.match(String(r.headers.get("x-request-id")), /^[0-9a-f-]{36}$/);
  });

  it("malformed JSON and unknown routes get the same envelope", async () => {
    const admin = await makeAdmin();

    const badJson = await api.call("POST", "/products", { token: admin.token, raw: "{oops" });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.code, "VALIDATION_FAILED");
    assert.equal(badJson.body.message, "Request body is not valid JSON");

    const unknown = await api.call("GET", "/nothing-here");
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.code, "NOT_FOUND");
    assert.equal(unknown.body.success, false);
  });
});
