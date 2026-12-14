import "./helpers/env";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import Admin from "../src/models/Admin";
import { ADMIN_DESIGNATIONS, PROFILE_STATUS } from "../src/types/auth.types";
import { Api, startApp } from "./helpers/app";
import { connect, disconnect, makeAdmin, makeMerchant, resetDatabase } from "./helpers/db";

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

describe("admin designations", () => {
  it("a CEO can approve a partner and see every admin account", async () => {
    const ceo = await makeAdmin({ designation: ADMIN_DESIGNATIONS.CEO });
    const shop = await makeMerchant({ profileStatus: PROFILE_STATUS.UNDER_REVIEW });

    const reviewed = await api.call("PATCH", `/merchants/${shop.id}/review`, {
      token: ceo.token,
      body: { status: "approved" },
    });
    assert.equal(reviewed.status, 200);
    assert.equal(reviewed.body.data.profileStatus, "approved");

    const accounts = await api.call("GET", "/admin/auth/accounts", { token: ceo.token });
    assert.equal(accounts.status, 200);
    assert.equal(accounts.body.data[0].designation, "CEO");
  });

  it("a Developer can do neither", async () => {
    const developer = await makeAdmin({ designation: ADMIN_DESIGNATIONS.DEVELOPER });
    const shop = await makeMerchant({ profileStatus: PROFILE_STATUS.UNDER_REVIEW });

    const reviewed = await api.call("PATCH", `/merchants/${shop.id}/review`, {
      token: developer.token,
      body: { status: "approved" },
    });
    assert.equal(reviewed.status, 403);
    const accounts = await api.call("GET", "/admin/auth/accounts", { token: developer.token });
    assert.equal(accounts.status, 403);
  });

  it("the database refuses a designation it doesn't know", async () => {
    await assert.rejects(
      Admin.create({ name: "X", email: "x@test.local", password: "unused", designation: "Chairman" }),
    );
  });
});
