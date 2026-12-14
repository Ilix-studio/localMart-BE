import "./helpers/env";

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { OFFER_SECONDS } from "../src/services/dispatch.service";
import { devSkipsApproval } from "../src/types/auth.types";

describe("delivery dispatch", () => {
  it("gives a driver a short, fixed time to answer an offer", () => {
    assert.ok(OFFER_SECONDS >= 10 && OFFER_SECONDS <= 60);
  });

  it("skips the approval hold only in development with the explicit flag", () => {
    const keep = { env: process.env.NODE_ENV, flag: process.env.ALLOW_DEV_LOGIN };
    try {
      process.env.ALLOW_DEV_LOGIN = "true";
      process.env.NODE_ENV = "production";
      assert.equal(devSkipsApproval(), false);
      process.env.NODE_ENV = "development";
      assert.equal(devSkipsApproval(), true);
      process.env.ALLOW_DEV_LOGIN = "false";
      assert.equal(devSkipsApproval(), false);
    } finally {
      process.env.NODE_ENV = keep.env;
      if (keep.flag === undefined) delete process.env.ALLOW_DEV_LOGIN;
      else process.env.ALLOW_DEV_LOGIN = keep.flag;
    }
  });
});
