/**
 * Points the app at a disposable database and fixes the secrets the tests
 * sign with. Every test file imports this first, before anything reads the
 * database settings, so the real `.env` can never aim a test at a real database.
 */
import "./helpers/env";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";

import Banner from "../src/models/Banner";
import { Api, startApp } from "./helpers/app";
import { connect, disconnect, makeAdmin, makeCustomer, resetDatabase } from "./helpers/db";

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
  await resetDatabase();
});

const newBanner = {
  image: "https://res.cloudinary.com/demo/image/upload/puja.jpg",
  title: "Durga Puja picks",
  description: "Puja samagri, new clothes, mishti",
  offerText: "Flat 20% off",
};

const makeBanner = (fields: { title: string; position?: number; isActive?: boolean }) =>
  Banner.create({ image: newBanner.image, ...fields });

describe("GET /api/banners (public)", () => {
  it("lists only shown banners, lowest position first", async () => {
    await makeBanner({ title: "Second", position: 2 });
    await makeBanner({ title: "First", position: 1 });
    await makeBanner({ title: "Hidden", position: 0, isActive: false });

    const r = await api.call("GET", "/banners");

    assert.equal(r.status, 200);
    assert.deepEqual(
      r.body.data.map((b: { title: string }) => b.title),
      ["First", "Second"],
    );
    assert.deepEqual(r.body.meta, { page: 1, limit: 50, total: 2, totalPages: 1 });
  });

  it("reads one shown banner by id, and hides the rest", async () => {
    const shown = await Banner.create({ ...newBanner });
    const hidden = await makeBanner({ title: "Hidden", isActive: false });

    const r = await api.call("GET", `/banners/${shown.id}`);
    assert.equal(r.status, 200);
    assert.deepEqual(
      { ...r.body.data, createdAt: undefined, updatedAt: undefined },
      {
        id: shown.id,
        ...newBanner,
        position: 0,
        isActive: true,
        createdAt: undefined,
        updatedAt: undefined,
      },
    );

    assert.equal((await api.call("GET", `/banners/${hidden.id}`)).status, 404);
    assert.equal((await api.call("GET", `/banners/${randomUUID()}`)).status, 404);
    assert.equal((await api.call("GET", "/banners/not-an-id")).status, 400);
  });

  it("leaves unset text out rather than sending null", async () => {
    const plain = await makeBanner({ title: "Plain" });

    const r = await api.call("GET", `/banners/${plain.id}`);

    assert.equal("description" in r.body.data, false);
    assert.equal("offerText" in r.body.data, false);
  });
});

describe("admin banner writes", () => {
  it("require a signed-in admin", async () => {
    const banner = await makeBanner({ title: "Existing" });
    const customer = await makeCustomer();

    const calls: [string, string, unknown?][] = [
      ["GET", "/banners/admin"],
      ["GET", `/banners/admin/${banner.id}`],
      ["POST", "/banners", newBanner],
      ["PATCH", `/banners/${banner.id}`, { title: "Changed" }],
      ["DELETE", `/banners/${banner.id}`],
    ];
    for (const [method, path, body] of calls) {
      assert.equal((await api.call(method, path, { body })).status, 401, `${method} ${path}`);
      const asCustomer = await api.call(method, path, { body, token: customer.token });
      assert.equal(asCustomer.status, 403, `${method} ${path}`);
    }
    assert.equal(
      (await Banner.findById(banner.id).orFail()).title,
      "Existing",
    );
  });

  it("create, read, update and delete a banner", async () => {
    const admin = await makeAdmin();

    const created = await api.call("POST", "/banners", { token: admin.token, body: newBanner });
    assert.equal(created.status, 201);
    assert.equal(created.body.data.title, newBanner.title);
    assert.equal(created.body.data.isActive, true);
    const { id } = created.body.data;

    const hidden = await api.call("PATCH", `/banners/${id}`, {
      token: admin.token,
      body: { isActive: false, offerText: null, position: 3 },
    });
    assert.equal(hidden.status, 200);
    assert.equal(hidden.body.data.isActive, false);
    assert.equal(hidden.body.data.position, 3);
    assert.equal("offerText" in hidden.body.data, false);

    // Hidden from shoppers, still there for the admin.
    assert.equal((await api.call("GET", `/banners/${id}`)).status, 404);
    const read = await api.call("GET", `/banners/admin/${id}`, { token: admin.token });
    assert.equal(read.status, 200);
    assert.equal(read.body.data.description, newBanner.description);

    const deleted = await api.call("DELETE", `/banners/${id}`, { token: admin.token });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body.data, { id });
    assert.equal(await Banner.countDocuments(), 0);

    assert.equal((await api.call("DELETE", `/banners/${id}`, { token: admin.token })).status, 404);
    assert.equal(
      (await api.call("PATCH", `/banners/${id}`, { token: admin.token, body: { title: "X" } })).status,
      404,
    );
  });

  it("keep a picture's colour until the picture changes", async () => {
    const admin = await makeAdmin();
    const created = await api.call("POST", "/banners", {
      token: admin.token,
      body: { ...newBanner, color: "#E9D8C1" },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.data.color, "#E9D8C1");
    const id = created.body.data.id;

    // Other changes keep it.
    const retitled = await api.call("PATCH", `/banners/${id}`, {
      token: admin.token,
      body: { title: "Renamed" },
    });
    assert.equal(retitled.body.data.color, "#E9D8C1");

    // A new picture without a colour drops the old picture's.
    const repictured = await api.call("PATCH", `/banners/${id}`, {
      token: admin.token,
      body: { image: "https://res.cloudinary.com/demo/image/upload/diwali.jpg" },
    });
    assert.equal(repictured.status, 200);
    assert.equal("color" in repictured.body.data, false);

    const recoloured = await api.call("PATCH", `/banners/${id}`, {
      token: admin.token,
      body: { color: "#3A2A1E" },
    });
    assert.equal(recoloured.body.data.color, "#3A2A1E");

    // A design has none.
    const designed = await api.call("PATCH", `/banners/${id}`, {
      token: admin.token,
      body: { image: null, design: { theme: "forest", art: "produce" } },
    });
    assert.equal(designed.status, 200);
    assert.equal("color" in designed.body.data, false);
    assert.equal((await Banner.findById(id).orFail()).color, null);
  });

  it("keep the admin's own text and button colours, and clear them with null", async () => {
    const admin = await makeAdmin();
    const colours = { titleColor: "#7A2142", descriptionColor: "#3E423C", buttonColor: "#F4B23E" };
    const created = await api.call("POST", "/banners", {
      token: admin.token,
      body: { ...newBanner, ...colours },
    });
    assert.equal(created.status, 201);
    assert.deepEqual(
      [created.body.data.titleColor, created.body.data.descriptionColor, created.body.data.buttonColor],
      Object.values(colours),
    );

    const cleared = await api.call("PATCH", `/banners/${created.body.data.id}`, {
      token: admin.token,
      body: { titleColor: null, buttonColor: null },
    });
    assert.equal(cleared.status, 200);
    assert.equal("titleColor" in cleared.body.data, false);
    assert.equal("buttonColor" in cleared.body.data, false);
    assert.equal(cleared.body.data.descriptionColor, "#3E423C");

    const bad = await api.call("POST", "/banners", {
      token: admin.token,
      body: { ...newBanner, buttonColor: "orange" },
    });
    assert.equal(bad.status, 400);
  });

  it("lists every banner for the admin, filterable by shown or hidden", async () => {
    const admin = await makeAdmin();
    await makeBanner({ title: "Shown", position: 1 });
    await makeBanner({ title: "Hidden", position: 0, isActive: false });

    const all = await api.call("GET", "/banners/admin", { token: admin.token });
    assert.deepEqual(
      all.body.data.map((b: { title: string }) => b.title),
      ["Hidden", "Shown"],
    );

    const hidden = await api.call("GET", "/banners/admin?isActive=false", { token: admin.token });
    assert.deepEqual(
      hidden.body.data.map((b: { title: string }) => b.title),
      ["Hidden"],
    );
  });

  it("refuse a banner without an http(s) picture or a title, and an empty change", async () => {
    const admin = await makeAdmin();
    const banner = await makeBanner({ title: "Existing" });

    for (const body of [
      { ...newBanner, image: "javascript:alert(1)" },
      { ...newBanner, image: "/relative.png" },
      { ...newBanner, title: "   " },
      { image: newBanner.image },
      { ...newBanner, position: -1 },
    ]) {
      const r = await api.call("POST", "/banners", { token: admin.token, body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.code, "VALIDATION_FAILED");
    }

    const empty = await api.call("PATCH", `/banners/${banner.id}`, { token: admin.token, body: {} });
    assert.equal(empty.status, 400);
    assert.equal(await Banner.countDocuments(), 1);
  });
});

describe("designed banners (drawn by the apps, no picture)", () => {
  const designed = {
    title: "Fresh from local farms",
    design: { theme: "forest", art: "produce" },
  };

  it("create and read one without a picture", async () => {
    const admin = await makeAdmin();

    const created = await api.call("POST", "/banners", { token: admin.token, body: designed });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.data.design, designed.design);
    assert.equal("image" in created.body.data, false);

    const read = await api.call("GET", `/banners/${created.body.data.id}`);
    assert.equal(read.status, 200);
    assert.deepEqual(read.body.data.design, designed.design);
  });

  it("switch between a picture and a design", async () => {
    const admin = await makeAdmin();
    const banner = await makeBanner({ title: "Pictured" });

    // Both at once, or a design while the picture stays, is refused.
    for (const body of [
      { design: designed.design },
      { image: newBanner.image, design: designed.design },
    ]) {
      const r = await api.call("PATCH", `/banners/${banner.id}`, { token: admin.token, body });
      assert.equal(r.status, 400, JSON.stringify(body));
    }

    const toDesign = await api.call("PATCH", `/banners/${banner.id}`, {
      token: admin.token,
      body: { image: null, design: designed.design },
    });
    assert.equal(toDesign.status, 200);
    assert.equal("image" in toDesign.body.data, false);
    assert.deepEqual(toDesign.body.data.design, designed.design);

    // Clearing the design without a picture would leave nothing to show.
    const bare = await api.call("PATCH", `/banners/${banner.id}`, {
      token: admin.token,
      body: { design: null },
    });
    assert.equal(bare.status, 400);

    const back = await api.call("PATCH", `/banners/${banner.id}`, {
      token: admin.token,
      body: { image: newBanner.image, design: null },
    });
    assert.equal(back.status, 200);
    assert.equal(back.body.data.image, newBanner.image);
    assert.equal("design" in back.body.data, false);
    // Stored as null, so the banner has exactly one of a picture and a design.
    const row = await Banner.findById(banner.id).orFail();
    assert.equal(row.design, null);
  });

  it("refuse a colour on a design, or one that isn't #RRGGBB", async () => {
    const admin = await makeAdmin();

    for (const body of [
      { ...designed, color: "#E9D8C1" },
      { ...newBanner, color: "beige" },
      { ...newBanner, color: "#E9D8C" },
    ]) {
      const r = await api.call("POST", "/banners", { token: admin.token, body });
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal(await Banner.countDocuments(), 0);
  });

  it("refuse both, neither, or a design the apps can't draw", async () => {
    const admin = await makeAdmin();

    for (const body of [
      { title: "Neither" },
      { ...designed, image: newBanner.image },
      { ...designed, design: { theme: "neon", art: "produce" } },
      { ...designed, design: { theme: "forest", art: "rockets" } },
      { ...designed, design: { theme: "forest" } },
      { ...designed, design: { ...designed.design, svg: "<svg/>" } },
    ]) {
      const r = await api.call("POST", "/banners", { token: admin.token, body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.code, "VALIDATION_FAILED");
    }
    assert.equal(await Banner.countDocuments(), 0);
  });
});
