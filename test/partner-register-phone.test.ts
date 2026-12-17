import "./helpers/env";

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";

import type { DecodedIdToken } from "firebase-admin/auth";

import Driver from "../src/models/Driver";
import * as firebase from "../src/services/firebase.service";
import { Api, startApp } from "./helpers/app";
import { connect, disconnect, resetDatabase } from "./helpers/db";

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
afterEach(() => mock.restoreAll());

/** What Firebase Admin would decode from a phone-OTP sign-in for `phone` (10 digits). */
const phoneToken = (uid: string, phone: string): DecodedIdToken => {
  const now = Math.floor(Date.now() / 1000);
  return {
    uid,
    sub: uid,
    aud: "test-project",
    iss: "https://securetoken.google.com/test-project",
    iat: now,
    exp: now + 3600,
    auth_time: now,
    phone_number: `+91${phone}`,
    firebase: { identities: {}, sign_in_provider: "phone" },
  };
};

/** Makes Firebase Admin accept any token as `decoded`. */
const firebaseReturns = (decoded: DecodedIdToken) =>
  mock.method(firebase, "verifyFirebaseIdToken", async (_idToken: string) => ({ ok: true as const, decoded }));

const signup = (fields: Record<string, unknown> = {}) =>
  api.call("POST", "/drivers/register", {
    body: { name: "Ravi Das", email: "ravi@test.local", password: "deliver-2026", phoneNumber: "9000000202", ...fields },
  });

describe("POST /api/drivers/register with a text-message code", () => {
  it("stores the number as verified, so a later code sign-in finds the same account", async () => {
    firebaseReturns(phoneToken("uid-ravi", "9000000202"));

    const created = await signup({ phoneIdToken: "otp-token" });
    assert.equal(created.status, 201);
    const driver = await Driver.findById(created.body.data.id).lean();
    assert.equal(driver?.phoneVerified, true);
    assert.equal(driver?.firebaseUid, "uid-ravi");

    // Same number, new Firebase uid (e.g. after a project move): still the same account, matched by number.
    mock.restoreAll();
    firebaseReturns(phoneToken("uid-ravi-2", "9000000202"));
    const signedIn = await api.call("POST", "/drivers/auth/phone", { body: { idToken: "otp-token" } });
    assert.equal(signedIn.status, 200);
    assert.equal(signedIn.body.data.id, created.body.data.id);
    assert.equal(await Driver.countDocuments(), 1);
  });

  it("refuses a code for a different number than the one typed", async () => {
    firebaseReturns(phoneToken("uid-ravi", "9000000303"));

    const res = await signup({ phoneIdToken: "otp-token" });
    assert.equal(res.status, 400);
    assert.equal(await Driver.countDocuments(), 0);
  });

  it("refuses a number that already has a verified account", async () => {
    await Driver.create({ name: "Ravi Das", phoneNumber: "9000000202", provider: "phone", firebaseUid: "uid-old" });
    firebaseReturns(phoneToken("uid-ravi", "9000000202"));

    const res = await signup({ phoneIdToken: "otp-token" });
    assert.equal(res.status, 409);
    assert.equal(await Driver.countDocuments(), 1);
  });

  it("without a code, the typed number stays unverified", async () => {
    const res = await signup();
    assert.equal(res.status, 201);
    const driver = await Driver.findById(res.body.data.id).lean();
    assert.equal(driver?.phoneVerified, false);
  });
});
