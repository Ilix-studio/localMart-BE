import "./helpers/env";

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";

import type { DecodedIdToken } from "firebase-admin/auth";

import prisma from "../src/config/prisma";
import * as firebase from "../src/services/firebase.service";
import { ROLES } from "../src/types/auth.types";
import { generateToken } from "../src/utils/jwt";
import { hashPassword } from "../src/utils/password";
import { Api, startApp } from "./helpers/app";
import { migrate, resetDatabase } from "./helpers/db";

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
afterEach(() => mock.restoreAll());

const DAY = 86_400_000;

/** A farmer with one rice crop, and a session token for them. */
const farmerWithCrop = async (fields: { email?: string; password?: string; firebaseUid?: string; provider?: string }) => {
  const farmer = await prisma.farmer.create({
    data: {
      name: "Asha Bora",
      phoneNumber: `9${Math.floor(Math.random() * 1e9).toString().padStart(9, "0")}`,
      email: fields.email,
      password: fields.password ? await hashPassword(fields.password) : undefined,
      firebaseUid: fields.firebaseUid,
      provider: fields.provider,
    },
  });
  const crop = await prisma.farmerCrop.create({
    data: {
      farmerId: farmer.id,
      crop: "rice",
      plantedOn: new Date(Date.now() - 10 * DAY),
      expectedHarvestOn: new Date(Date.now() + 110 * DAY),
    },
  });
  return { farmer, crop, token: generateToken({ id: farmer.id, role: ROLES.FARMER }) };
};

const cropCount = (id: string) => prisma.farmerCrop.count({ where: { id } });

/** What Firebase Admin would decode from a phone-OTP sign-in `ageSeconds` ago. */
const phoneSignIn = (uid: string, ageSeconds: number): DecodedIdToken => {
  const now = Math.floor(Date.now() / 1000);
  return {
    uid,
    sub: uid,
    aud: "test-project",
    iss: "https://securetoken.google.com/test-project",
    iat: now,
    exp: now + 3600,
    auth_time: now - ageSeconds,
    phone_number: "+919000000101",
    firebase: { identities: {}, sign_in_provider: "phone" },
  };
};

/** Makes Firebase Admin accept any token as `decoded`. */
const firebaseReturns = (decoded: DecodedIdToken) =>
  mock.method(firebase, "verifyFirebaseIdToken", async (_idToken: string) => ({ ok: true as const, decoded }));

describe("DELETE /api/farmers/me/crops/:id needs the farmer to prove it's them", () => {
  it("an email farmer must give their password", async () => {
    const { crop, token } = await farmerWithCrop({ email: "asha@test.local", password: "paddy-2026" });
    const remove = (body?: unknown) => api.call("DELETE", `/farmers/me/crops/${crop.id}`, { token, body });

    const none = await remove();
    assert.equal(none.status, 400);
    assert.equal(none.body.code, "VALIDATION_FAILED");

    const wrong = await remove({ password: "guess" });
    assert.equal(wrong.status, 403, "a wrong password is not a dead session");
    assert.equal(wrong.body.code, "INVALID_CREDENTIALS");
    assert.equal(await cropCount(crop.id), 1);

    const right = await remove({ password: "paddy-2026" });
    assert.equal(right.status, 200);
    assert.equal(await cropCount(crop.id), 0);
  });

  it("a phone farmer must give a token from a sign-in in the last few minutes", async () => {
    const { crop, token } = await farmerWithCrop({ firebaseUid: "uid-asha", provider: "phone" });
    const remove = () => api.call("DELETE", `/farmers/me/crops/${crop.id}`, { token, body: { idToken: "otp-token" } });

    firebaseReturns(phoneSignIn("uid-asha", 60 * 60));
    const stale = await remove();
    assert.equal(stale.status, 403, "the app can mint a token from this morning's sign-in without asking");
    assert.match(stale.body.message, /too old/);

    mock.restoreAll();
    firebaseReturns(phoneSignIn("uid-someone-else", 10));
    assert.equal((await remove()).status, 403, "another account's OTP");
    assert.equal(await cropCount(crop.id), 1);

    mock.restoreAll();
    const fresh = firebaseReturns(phoneSignIn("uid-asha", 10));
    assert.equal((await remove()).status, 200);
    assert.equal(fresh.mock.calls[0].arguments[0], "otp-token");
    assert.equal(await cropCount(crop.id), 0);
  });

  it("a token Firebase rejects is refused, and a phone farmer has no password to fall back on", async () => {
    const { crop, token } = await farmerWithCrop({ firebaseUid: "uid-asha", provider: "phone" });
    mock.method(firebase, "verifyFirebaseIdToken", async (_idToken: string) => ({
      ok: false as const,
      status: 401,
      message: "Invalid or expired token",
      code: "TOKEN_INVALID" as const,
    }));

    const forged = await api.call("DELETE", `/farmers/me/crops/${crop.id}`, { token, body: { idToken: "forged" } });
    assert.equal(forged.status, 403);
    const noPassword = await api.call("DELETE", `/farmers/me/crops/${crop.id}`, { token, body: { password: "anything" } });
    assert.equal(noPassword.status, 403);
    assert.equal(await cropCount(crop.id), 1);
  });

  it("the right password still can't remove another farmer's crop", async () => {
    const { token } = await farmerWithCrop({ email: "asha@test.local", password: "paddy-2026" });
    const other = await farmerWithCrop({ email: "ravi@test.local", password: "ravi-pass" });

    const r = await api.call("DELETE", `/farmers/me/crops/${other.crop.id}`, { token, body: { password: "paddy-2026" } });
    assert.equal(r.status, 404);
    assert.equal(await cropCount(other.crop.id), 1);
  });
});
