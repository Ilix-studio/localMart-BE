import "./helpers/env";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import prisma from "../src/config/prisma";
import { ROLES } from "../src/types/auth.types";
import { generateToken } from "../src/utils/jwt";
import { Api, startApp } from "./helpers/app";
import { makeAdmin, makeMerchant, migrate, resetDatabase } from "./helpers/db";

let api: Api;

before(async () => {
  migrate();
  api = await startApp();
});

after(async () => {
  await api.close();
  await prisma.$disconnect();
});

beforeEach(resetDatabase);

const DAY = 86_400_000;
const daysFromNow = (n: number) => new Date(Date.now() + n * DAY);

/** Two farmers: one in Golaghat with three crops at different stages, one in Jorhat. */
const seed = async () => {
  const asha = await prisma.farmer.create({
    data: { name: "Asha Bora", phoneNumber: "+919000000101", village: "Golaghat", state: "Assam", landUnit: "bigha" },
  });
  const ravi = await prisma.farmer.create({
    data: { name: "Ravi Das", phoneNumber: "+919000000102", village: "Jorhat", state: "Assam" },
  });
  await prisma.farmerCrop.createMany({
    data: [
      { farmerId: asha.id, crop: "rice", area: 2, plantedOn: daysFromNow(-100), expectedHarvestOn: daysFromNow(20) },
      { farmerId: asha.id, crop: "tomato", plantedOn: daysFromNow(-90), expectedHarvestOn: daysFromNow(-10) },
      {
        farmerId: asha.id,
        crop: "potato",
        plantedOn: daysFromNow(-120),
        expectedHarvestOn: daysFromNow(-30),
        harvestedOn: daysFromNow(-25),
      },
      { farmerId: ravi.id, crop: "rice", plantedOn: daysFromNow(-10), expectedHarvestOn: daysFromNow(110) },
    ],
  });
  return { asha, ravi };
};

describe("GET /api/farmers/crops (cultivation record)", () => {
  it("is for admins only", async () => {
    const { asha } = await seed();
    const farmerToken = generateToken({ id: asha.id, role: ROLES.FARMER });

    assert.equal((await api.call("GET", "/farmers/crops")).status, 401);
    assert.equal((await api.call("GET", "/farmers/crops", { token: farmerToken })).status, 403);
  });

  it("lists every farmer's crops, unharvested soonest first, with the stage counts", async () => {
    const admin = await makeAdmin();
    await seed();

    const r = await api.call("GET", "/farmers/crops", { token: admin.token });

    assert.equal(r.status, 200);
    assert.deepEqual(
      r.body.data.map((c: { crop: string; stage: string }) => `${c.crop}:${c.stage}`),
      ["tomato:ready", "rice:growing", "rice:growing", "potato:harvested"],
    );
    const tomato = r.body.data[0];
    assert.equal(tomato.cropLabel, "Tomato");
    assert.equal(tomato.landUnit, "bigha");
    assert.equal(tomato.farmer.name, "Asha Bora");
    assert.equal(tomato.farmer.place, "Golaghat, Assam");
    assert.ok(tomato.daysToHarvest <= 0);
    assert.equal(r.body.data[3].daysToHarvest, undefined, "harvested has no countdown");
    assert.deepEqual(r.body.meta.stages, { growing: 2, ready: 1, harvested: 1 });
    assert.equal(r.body.meta.total, 4);
  });

  it("filters by stage, crop and farmer or place", async () => {
    const admin = await makeAdmin();
    await seed();
    const list = async (query: string) =>
      (await api.call("GET", `/farmers/crops?${query}`, { token: admin.token })).body;

    assert.deepEqual((await list("stage=ready")).data.map((c: { crop: string }) => c.crop), ["tomato"]);
    assert.deepEqual((await list("stage=harvested")).data.map((c: { crop: string }) => c.crop), ["potato"]);

    const rice = await list("crop=rice");
    assert.equal(rice.data.length, 2);
    assert.deepEqual(rice.meta.stages, { growing: 2, ready: 0, harvested: 0 });

    const jorhat = await list("search=jorhat");
    assert.deepEqual(jorhat.data.map((c: { farmer: { name: string } }) => c.farmer.name), ["Ravi Das"]);
  });

  it("refuses an unknown stage or crop, naming the field", async () => {
    const admin = await makeAdmin();
    for (const query of ["stage=sown", "crop=dragonfruit", "limit=101"]) {
      const r = await api.call("GET", `/farmers/crops?${query}`, { token: admin.token });
      assert.equal(r.status, 400, query);
      assert.match(r.body.details[0].path, /^query\./, query);
    }
  });
});

describe("GET /api/farmers (farmer list)", () => {
  it("carries each farmer's total land; merchants have none", async () => {
    const admin = await makeAdmin();
    await prisma.farmer.create({ data: { name: "Asha Bora", phoneNumber: "+919000000201", landSize: 9, landUnit: "acre" } });
    await prisma.farmer.create({ data: { name: "New Farmer", phoneNumber: "+919000000202" } });
    await makeMerchant();

    const farmers = await api.call("GET", "/farmers", { token: admin.token });
    const byName = Object.fromEntries(
      farmers.body.data.map((f: { name: string; landSize?: number; landUnit?: string }) => [f.name, [f.landSize, f.landUnit]]),
    );
    assert.deepEqual(byName["Asha Bora"], [9, "acre"]);
    assert.deepEqual(byName["New Farmer"], [undefined, "acre"], "no land entered yet");

    const merchants = await api.call("GET", "/merchants", { token: admin.token });
    assert.equal(merchants.body.data[0].landUnit, undefined);
  });
});
